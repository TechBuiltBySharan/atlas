import {
  type AtlasEvent,
  type FailureRule,
  type ProviderName,
  type RazorpayCredentials,
  type ScheduledWebhook,
  type WebhookTarget,
  type WhatsAppCredentials,
  type Workspace,
  createId,
  entityKey,
  generateFlowsKeyPair,
  hmacSha256Hex,
  randomSecret,
} from "./types.js";

import { fetchAtlasCallback, validateCallbackUrl } from "./callback-policy.js";

export type WebhookSignerFn = (
  target: WebhookTarget,
  body: string,
  creds: unknown,
) => Record<string, string>;

export class AtlasStore {
  private workspaces = new Map<string, Workspace>();
  private webhookSigners: Record<string, WebhookSignerFn> = {};
  private webhookPolicies?: Map<string, ((url: string) => void) | undefined>;

  private realtimeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private realtimeStopped = false;

  constructor(
    private readonly onDeleteWorkspace?: (id: string) => void,
    private readonly onRealtimeState?: (ws: Workspace) => void,
  ) {}

  private clearRealtimeTimer(id: string): void {
    const timer = this.realtimeTimers.get(id);
    if (timer) clearTimeout(timer);
    this.realtimeTimers.delete(id);
  }

  stopRealtimeScheduler(): void {
    this.realtimeStopped = true;
    for (const id of this.realtimeTimers.keys()) this.clearRealtimeTimer(id);
  }

  private persistRealtime(ws: Workspace): void {
    if (ws.clockMode === "realtime" && this.workspaces.get(ws.id) === ws) this.onRealtimeState?.(ws);
  }

  private armRealtime(ws: Workspace): void {
    if (ws.clockMode !== "realtime" || this.realtimeStopped || this.workspaces.get(ws.id) !== ws) return;
    this.clearRealtimeTimer(ws.id);
    let next = Infinity;
    for (const job of ws.scheduledWebhooks) if (job.status === "scheduled") next = Math.min(next, job.dueAt);
    if (!Number.isFinite(next)) return;
    // Node clamps overflow delays to 1ms. Cap them and re-arm when necessary.
    const delay = Math.max(0, Math.min(2_147_483_647, next - this.now(ws)));
    const timer = setTimeout(() => {
      if (this.realtimeTimers.get(ws.id) !== timer) return;
      this.realtimeTimers.delete(ws.id);
      void this.flushDueWebhooks(ws).catch(() => {
        // Persistence errors cannot become unhandled rejections or trigger a blind retry.
        console.error("[atlas] realtime scheduler failed to persist or deliver a job");
      }).finally(() => this.armRealtime(ws));
    }, delay);
    timer.unref();
    this.realtimeTimers.set(ws.id, timer);
  }

  setWebhookSigners(signers: Record<string, WebhookSignerFn>): void {
    this.webhookSigners = { ...this.webhookSigners, ...signers };
  }

  setWebhookPolicies(policies: ReadonlyArray<readonly [string, ((url: string) => void) | undefined]>): void {
    this.webhookPolicies = new Map(policies);
  }

  private validateProviderCallback(provider: string, url: string): void {
    if (this.webhookPolicies && !this.webhookPolicies.has(provider)) throw new Error("Webhook provider is not enabled");
    this.webhookPolicies?.get(provider)?.(url);
    validateCallbackUrl(url);
  }

  createWorkspace(id?: string, clockMode: "virtual" | "realtime" = "virtual"): Workspace {
    const workspaceId = id ?? createId("ws", this.workspaces.size + 1);
    if (this.workspaces.has(workspaceId)) {
      throw new Error(`Workspace already exists: ${workspaceId}`);
    }
    const now = Date.now();
    const ws: Workspace = {
      id: workspaceId,
      createdAt: now,
      clockMs: now,
      clockMode,
      events: [],
      entities: new Map(),
      failureRules: [],
      webhooks: {},
      credentials: {},
      scheduledWebhooks: [],
      counters: {},
    };
    this.workspaces.set(workspaceId, ws);
    this.appendEvent(ws, { type: "workspace.created" });
    return ws;
  }

  getWorkspace(id: string): Workspace {
    const ws = this.workspaces.get(id);
    if (!ws) throw new Error(`Workspace not found: ${id}`);
    return ws;
  }

  tryGetWorkspace(id: string): Workspace | undefined {
    return this.workspaces.get(id);
  }

  listWorkspaces(): Workspace[] {
    return [...this.workspaces.values()];
  }

  deleteWorkspace(id: string): void {
    if (!this.workspaces.has(id)) throw new Error(`Workspace not found: ${id}`);
    // Persist the deletion before reporting success. A persistence failure leaves
    // the in-memory workspace available instead of making it reappear on restart.
    this.onDeleteWorkspace?.(id);
    this.workspaces.delete(id);
    this.clearRealtimeTimer(id);
  }

  /** Replace or insert a fully formed workspace (used by SQLite hydrate). */
  importWorkspace(ws: Workspace): void {
    this.clearRealtimeTimer(ws.id);
    this.workspaces.set(ws.id, ws);
    if (ws.clockMode === "realtime") {
      let recovered = false;
      for (const job of ws.scheduledWebhooks) {
        if (job.status !== "sending") continue;
        // A crash between send and response has uncertain outcome. Never replay it silently.
        job.status = "failed";
        job.error = "delivery outcome unknown after restart; not replayed";
        this.appendEvent(ws, { provider: job.provider, type: "webhook.delivery_failed", data: { event: job.event, error: job.error, jobId: job.id } });
        recovered = true;
      }
      if (recovered) this.persistRealtime(ws);
      this.armRealtime(ws);
    }
  }

  now(ws: Workspace): number {
    return ws.clockMode === "realtime" ? Date.now() : ws.clockMs;
  }

  async advanceClock(ws: Workspace, ms: number): Promise<ScheduledWebhook[]> {
    if (ms < 0) throw new Error("Cannot advance clock by negative ms");
    ws.clockMs += ms;
    this.appendEvent(ws, { type: "clock.advanced", data: { ms, now: ws.clockMs } });
    return this.flushDueWebhooks(ws);
  }

  nextCounter(ws: Workspace, key: string): number {
    const n = (ws.counters[key] ?? 0) + 1;
    ws.counters[key] = n;
    return n;
  }

  appendEvent(
    ws: Workspace,
    partial: Omit<AtlasEvent, "id" | "at" | "workspaceId"> & { id?: string },
  ): AtlasEvent {
    const event: AtlasEvent = {
      id: partial.id ?? createId("evt", this.nextCounter(ws, "event")),
      at: this.now(ws),
      workspaceId: ws.id,
      ...partial,
    };
    ws.events.push(event);
    return event;
  }

  setEntity(ws: Workspace, provider: ProviderName, kind: string, id: string, value: unknown): void {
    ws.entities.set(entityKey(provider, kind, id), value);
  }

  getEntity<T>(ws: Workspace, provider: ProviderName, kind: string, id: string): T | undefined {
    return ws.entities.get(entityKey(provider, kind, id)) as T | undefined;
  }

  listEntities<T>(ws: Workspace, provider: ProviderName, kind: string): T[] {
    const prefix = `${provider}:${kind}:`;
    const out: T[] = [];
    for (const [key, value] of ws.entities) {
      if (key.startsWith(prefix)) out.push(value as T);
    }
    return out;
  }

  setFailureRules(ws: Workspace, rules: FailureRule[]): void {
    ws.failureRules = rules;
    this.appendEvent(ws, { type: "failures.set", data: { rules } });
  }

  consumeFailureRule<T extends FailureRule["type"]>(
    ws: Workspace,
    type: T,
    match?: (rule: Extract<FailureRule, { type: T }>) => boolean,
  ): Extract<FailureRule, { type: T }> | undefined {
    const idx = ws.failureRules.findIndex((r) => {
      if (r.type !== type) return false;
      return match ? match(r as Extract<FailureRule, { type: T }>) : true;
    });
    if (idx < 0) return undefined;
    const rule = ws.failureRules[idx] as Extract<FailureRule, { type: T }>;

    if ("count" in rule) {
      const nextCount = rule.count - 1;
      if (nextCount <= 0) ws.failureRules.splice(idx, 1);
      else ws.failureRules[idx] = { ...rule, count: nextCount };
    } else if ("remaining" in rule) {
      const next = rule.remaining - 1;
      if (next <= 0) ws.failureRules.splice(idx, 1);
      else ws.failureRules[idx] = { ...rule, remaining: next };
    } else {
      ws.failureRules.splice(idx, 1);
    }
    return rule;
  }

  setWebhook(ws: Workspace, provider: ProviderName, target: WebhookTarget): void {
    this.validateProviderCallback(provider, target.url);
    ws.webhooks[provider] = target;
    this.appendEvent(ws, {
      provider,
      type: "webhook.target.set",
      data: { url: target.url },
    });
  }

  issueRazorpayCredentials(ws: Workspace): RazorpayCredentials {
    const n = this.nextCounter(ws, "rzp_key");
    const creds: RazorpayCredentials = {
      keyId: `rzp_test_atlas_${n}_${randomSecret(12)}`,
      keySecret: randomSecret(16),
      webhookSecret: randomSecret(16),
    };
    ws.credentials.razorpay = creds;
    this.appendEvent(ws, { provider: "razorpay", type: "credentials.issued" });
    return creds;
  }

  issueWhatsAppCredentials(ws: Workspace, opts?: Partial<WhatsAppCredentials>): WhatsAppCredentials {
    const n = this.nextCounter(ws, "wa_phone");
    const pair = generateFlowsKeyPair();
    const creds = {
      accessToken: opts?.accessToken ?? `atlas_wa_token_${randomSecret(12)}`,
      phoneNumberId: opts?.phoneNumberId ?? `100${BigInt("0x" + randomSecret(5)).toString().padStart(13, "0")}`,
      displayPhoneNumber: opts?.displayPhoneNumber ?? `+1555000${String(n).padStart(4, "0")}`,
      wabaId: opts?.wabaId ?? `waba_${n}_${randomSecret(12)}`,
      appSecret: opts?.appSecret ?? randomSecret(16),
      verifyToken: opts?.verifyToken ?? `atlas_verify_${n}`,
      flowsPrivateKeyPem: opts?.flowsPrivateKeyPem ?? pair.privateKeyPem,
      flowsPublicKeyPem: opts?.flowsPublicKeyPem ?? pair.publicKeyPem,
      consumerFlowsPublicKeyPem: opts?.consumerFlowsPublicKeyPem,
    };
    for (const other of this.workspaces.values()) {
      if (other.id === ws.id) continue;
      const existing = other.credentials.whatsapp as WhatsAppCredentials | undefined;
      if (!existing) continue;
      if (existing.accessToken === creds.accessToken || existing.phoneNumberId === creds.phoneNumberId || existing.wabaId === creds.wabaId) {
        throw new Error("WhatsApp credentials already assigned to another workspace");
      }
    }
    ws.credentials.whatsapp = creds;
    this.appendEvent(ws, { provider: "whatsapp", type: "credentials.issued" });
    return creds;
  }

  private findUniqueWorkspace(predicate: (ws: Workspace) => boolean): Workspace | undefined {
    let found: Workspace | undefined;
    for (const ws of this.workspaces.values()) {
      if (!predicate(ws)) continue;
      if (found) return undefined; // Ambiguous legacy IDs must not route arbitrarily.
      found = ws;
    }
    return found;
  }

  findWorkspaceByRazorpayKey(keyId: string, keySecret?: string): Workspace | undefined {
    return this.findUniqueWorkspace((ws) => {
      const creds = ws.credentials.razorpay as RazorpayCredentials | undefined;
      // Legacy duplicate key IDs remain valid for authenticated calls where the
      // secret uniquely identifies the workspace. Key-only checkout must fail closed.
      return creds?.keyId === keyId && (keySecret === undefined || creds.keySecret === keySecret);
    });
  }

  findWorkspaceByWhatsAppToken(token: string): Workspace | undefined {
    return this.findUniqueWorkspace((ws) =>
      (ws.credentials.whatsapp as WhatsAppCredentials | undefined)?.accessToken === token,
    );
  }

  findWorkspaceByPhoneNumberId(phoneNumberId: string): Workspace | undefined {
    return this.findUniqueWorkspace((ws) =>
      (ws.credentials.whatsapp as WhatsAppCredentials | undefined)?.phoneNumberId === phoneNumberId,
    );
  }

  /**
   * Schedule a provider webhook. Applies delay/duplicate/drop failure rules.
   * Returns the scheduled jobs (0..N). Does not deliver unless due immediately.
   */
  scheduleWebhook(
    ws: Workspace,
    provider: ProviderName,
    event: string,
    payload: unknown,
  ): ScheduledWebhook[] {
    const target = ws.webhooks[provider];
    if (!target) {
      this.appendEvent(ws, {
        provider,
        type: "webhook.skipped_no_target",
        data: { event },
      });
      return [];
    }

    const drop = this.consumeFailureRule(
      ws,
      "webhook.drop",
      (r) => r.provider === provider && (!r.event || r.event === event),
    );
    if (drop) {
      const dropped: ScheduledWebhook = {
        id: createId("wh", this.nextCounter(ws, "webhook")),
        provider,
        event,
        payload,
        body: JSON.stringify(payload),
        headers: {},
        dueAt: this.now(ws),
        attempts: 0,
        status: "dropped",
      };
      ws.scheduledWebhooks.push(dropped);
      this.appendEvent(ws, { provider, type: "webhook.dropped", data: { event } });
      this.persistRealtime(ws);
      return [dropped];
    }

    let delayMs = 0;
    const delayRule = this.consumeFailureRule(
      ws,
      "webhook.delay",
      (r) => r.provider === provider && (!r.event || r.event === event),
    );
    if (delayRule) delayMs = delayRule.ms;

    let copies = 1;
    const dup = this.consumeFailureRule(
      ws,
      "webhook.duplicate",
      (r) => r.provider === provider && (!r.event || r.event === event),
    );
    if (dup) copies = 2;

    // Frozen now — this is the exact string the signature below is computed
    // over, and delivery must send these same bytes even if `payload` embeds a
    // reference to an entity that a later synchronous call goes on to mutate.
    const body = JSON.stringify(payload);
    const creds = ws.credentials[provider];
    const headers = this.buildWebhookHeaders(provider, target, body, creds);
    const jobs: ScheduledWebhook[] = [];
    for (let i = 0; i < copies; i++) {
      const job: ScheduledWebhook = {
        id: createId("wh", this.nextCounter(ws, "webhook")),
        provider,
        event,
        payload,
        body,
        headers,
        dueAt: this.now(ws) + delayMs,
        attempts: 0,
        status: "scheduled",
      };
      ws.scheduledWebhooks.push(job);
      jobs.push(job);
      this.appendEvent(ws, {
        provider,
        type: "webhook.scheduled",
        data: { event, dueAt: job.dueAt, copy: i + 1, delayMs },
      });
    }

    if (ws.clockMode === "realtime") {
      // Record the pending work before starting the timer or acknowledging the consumer action.
      this.persistRealtime(ws);
      this.armRealtime(ws);
    } else {
      // Virtual clock retains its deterministic, explicit advance behavior.
      void this.flushDueWebhooks(ws);
    }
    return jobs;
  }

  buildWebhookHeaders(
    provider: ProviderName,
    target: WebhookTarget,
    body: string,
    creds?: unknown,
  ): Record<string, string> {
    const signer = this.webhookSigners[provider];
    if (signer) {
      return signer(target, body, creds ?? {});
    }
    if (provider === "razorpay") {
      return {
        "Content-Type": "application/json",
        "X-Razorpay-Signature": hmacSha256Hex(target.secret, body),
        "User-Agent": "Atlas-Razorpay-Simulator/0.1",
      };
    }
    const secret = target.appSecret ?? target.secret;
    return {
      "Content-Type": "application/json",
      "X-Hub-Signature-256": `sha256=${hmacSha256Hex(secret, body)}`,
      "User-Agent": "Atlas-WhatsApp-Simulator/0.1",
    };
  }

  async flushDueWebhooks(ws: Workspace): Promise<ScheduledWebhook[]> {
    const now = this.now(ws);
    const due = ws.scheduledWebhooks.filter((j) => j.status === "scheduled" && j.dueAt <= now);
    for (const job of due) {
      await this.deliverWebhook(ws, job);
    }
    return due;
  }

  private async deliverWebhook(ws: Workspace, job: ScheduledWebhook): Promise<void> {
    if (job.status !== "scheduled" || this.workspaces.get(ws.id) !== ws || (ws.clockMode === "realtime" && this.realtimeStopped)) return;
    const target = ws.webhooks[job.provider];
    if (!target) {
      job.status = "failed";
      job.error = "no webhook target";
      this.persistRealtime(ws);
      return;
    }
    // Claim the job synchronously, before the first await below. scheduleWebhook
    // fires flushDueWebhooks without awaiting it, so back-to-back scheduleWebhook
    // calls (e.g. subscription creation firing authenticated then active in one
    // synchronous burst) can re-enter flushDueWebhooks before this job's fetch
    // resolves — its status must stop matching the "scheduled" filter before that
    // happens, or the re-entrant flush delivers it a second time.
    job.status = "sending";
    job.attempts += 1;
    try {
      this.persistRealtime(ws);
    } catch {
      // Durable claim failed; no callback was attempted. Do not spin on the in-memory job.
      job.status = "failed";
      job.error = "delivery claim persistence failed; callback not attempted";
      throw new Error(job.error);
    }
    try {
      this.validateProviderCallback(job.provider, target.url);
      const res = await fetchAtlasCallback(target.url, {
        method: "POST",
        headers: job.headers,
        body: job.body,
      });
      job.responseStatus = res.status;
      job.status = res.ok ? "delivered" : "failed";
      if (!res.ok) job.error = `HTTP ${res.status}`;
      this.appendEvent(ws, {
        provider: job.provider,
        type: res.ok ? "webhook.delivered" : "webhook.delivery_failed",
        data: {
          event: job.event,
          status: res.status,
          jobId: job.id,
        },
      });
    } catch (err) {
      job.status = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      this.appendEvent(ws, {
        provider: job.provider,
        type: "webhook.delivery_failed",
        data: { event: job.event, error: job.error, jobId: job.id },
      });
    } finally {
      if (!this.realtimeStopped) this.persistRealtime(ws);
    }
  }
}

export const globalStore = new AtlasStore();
