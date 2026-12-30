import { randomUUID, timingSafeEqual } from "node:crypto";
import { type AtlasStore, type Workspace, hmacSha256Hex } from "@atlas/core";
import type { ProviderModule } from "@atlas/provider-sdk";
import { Hono } from "hono";
import { z } from "zod";

const provider = "ses";
type Credentials = { accessKeyId: string; secretAccessKey: string; region: string; webhookSecret: string; fixtureToken: string };
const credentials = (ws: Workspace) => ws.credentials[provider] as Credentials | undefined;
const address = z.string().email().max(254).refine(s => s.toLowerCase().endsWith(".invalid"), "Only synthetic .invalid email addresses are supported");
const content = z.object({ Data: z.string().max(65536), Charset: z.enum(["UTF-8", "US-ASCII"]).optional() }).strict();
const sendSchema = z.object({
  FromEmailAddress: address,
  Destination: z.object({ ToAddresses: z.array(address).max(50).optional(), CcAddresses: z.array(address).max(50).optional(), BccAddresses: z.array(address).max(50).optional() }).strict(),
  Content: z.object({ Simple: z.object({ Subject: content, Body: z.object({ Text: content.optional(), Html: content.optional() }).strict().refine(v => Boolean(v.Text || v.Html), "Missing body") }).strict() }).strict(),
  ConfigurationSetName: z.string().min(1).max(128).optional(),
  EmailTags: z.array(z.object({ Name: z.string().min(1).max(128), Value: z.string().max(256) }).strict()).max(50).optional(),
}).strict();
type Input = z.infer<typeof sendSchema>;
type Status = "queued" | "delayed" | "delivered" | "bounced" | "complained";
type Message = { id: string; createdAt: string; input: Input; recipients: Record<string, Status> };
const op = z.object({ messageId: z.string().min(1), recipient: address, event: z.enum(["Delivery", "Bounce", "DeliveryDelay", "Complaint"]) }).strict();
const transitions = { Delivery: { from: ["queued", "delayed"], to: "delivered" }, Bounce: { from: ["queued", "delayed"], to: "bounced" }, DeliveryDelay: { from: ["queued"], to: "delayed" }, Complaint: { from: ["delivered"], to: "complained" } } as const;

function assertLoopbackTarget(raw: string): void {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.hash) {
    throw new Error("Experimental SES callbacks require literal loopback HTTP(S) targets");
  }
}
function matchesToken(expected: string, actual: string): boolean {
  const a=Buffer.from(expected), b=Buffer.from(actual);
  return a.length===b.length && timingSafeEqual(a,b);
}
function notify(store: AtlasStore, ws: Workspace, message: Message, event: string, detail: Record<string, unknown> = {}) {
  const timestamp = new Date(store.now(ws)).toISOString();
  const tags = Object.fromEntries((message.input.EmailTags ?? []).map(t => [t.Name, [t.Value]]));
  const record = { eventType: event, mail: { timestamp: message.createdAt, messageId: message.id, source: message.input.FromEmailAddress, destination: Object.keys(message.recipients), tags }, ...detail };
  // SNS-shaped only, not AWS-signed. Atlas HMAC covers fixture bytes; never fetch AWS certificates.
  const envelope = { Type: "Notification", MessageId: randomUUID(), TopicArn: "arn:aws:sns:us-east-1:000000000000:atlas-ses-test", Timestamp: timestamp, Message: JSON.stringify(record) };
  store.appendEvent(ws, { provider, type: `email.${event.toLowerCase()}`, entityKind: "message", entityId: message.id, data: { eventId: envelope.MessageId } });
  store.scheduleWebhook(ws, provider, event, envelope);
}
function createApp(store: AtlasStore) {
  const app = new Hono();
  app.post("/v2/email/outbound-emails", async c => {
    // SDK-shaped authorization key is a fixture routing ID, not SigV4 verification.
    // An independent Atlas-only token prevents cross-workspace access by key ID alone.
    const key = /^AWS4-HMAC-SHA256 Credential=([^/ ,]+)\//.exec(c.req.header("authorization") ?? "")?.[1];
    const token = c.req.header("x-atlas-ses-fixture-token") ?? "";
    const matches = key ? store.listWorkspaces().filter(w => credentials(w)?.accessKeyId === key) : [];
    const ws = matches.length === 1 ? matches[0] : undefined;
    const creds = ws && credentials(ws);
    if (!ws || !creds?.fixtureToken || !matchesToken(creds.fixtureToken, token)) return c.json({ message: "Unknown Atlas SES fixture credential" }, 403);
    const parsed = sendSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ message: "Invalid or unsupported SES v2 Simple request" }, 400);
    const input = parsed.data, dest = input.Destination;
    const addresses = [...(dest.ToAddresses ?? []), ...(dest.CcAddresses ?? []), ...(dest.BccAddresses ?? [])];
    if (addresses.length < 1 || addresses.length > 50) return c.json({ message: "Require 1–50 recipients" }, 400);
    const emails = [...new Set(addresses)];
    const message: Message = { id: randomUUID(), createdAt: new Date(store.now(ws)).toISOString(), input, recipients: Object.fromEntries(emails.map(e => [e, "queued" as Status])) };
    store.setEntity(ws, provider, "message", message.id, message);
    notify(store, ws, message, "Send", { send: {} });
    return c.json({ MessageId: message.id }, 200);
  });
  return app;
}
export const sesModule: ProviderModule = {
  id: provider, displayName: "Amazon SES v2 (synthetic)", description: "Simple sends, per-recipient outcomes and synthetic SNS-shaped callbacks; loopback only, no AWS calls",
  mountPaths: ["/ses"], createApp,
  issueCredentials: (store, ws) => {
    const creds: Credentials = { accessKeyId: `ATLAS${randomUUID().replaceAll("-", "").toUpperCase()}`, secretAccessKey: randomUUID(), region: "us-east-1", webhookSecret: randomUUID(), fixtureToken: randomUUID() };
    ws.credentials[provider] = creds;
    store.appendEvent(ws, { provider, type: "credentials.issued" });
    return creds;
  }, getCredentials: credentials, setCredentials: (ws, creds) => { ws.credentials[provider] = creds; },
  redactCredentials: raw => ({ accessKeyId: (raw as Credentials).accessKeyId, region: (raw as Credentials).region }),
  validateWebhookTarget: assertLoopbackTarget,
  signWebhook: (target, body) => ({ "Content-Type": "application/json", "X-Atlas-Synthetic-SES-Signature": hmacSha256Hex(target.secret, body), "X-Atlas-Synthetic": "true" }),
  failureRuleSchemas: [],
  bootstrapHints: (base, raw) => {
    const creds = raw as Credentials;
    return { webhookPathSegment: provider, envVars: { SES_ENDPOINT: `${base}/ses`, ATLAS_SES_ACCESS_KEY_ID: creds.accessKeyId, ATLAS_SES_SECRET_ACCESS_KEY: creds.secretAccessKey, ATLAS_SES_REGION: creds.region, ATLAS_SES_FIXTURE_TOKEN: creds.fixtureToken } };
  },
  controlOps: [{ name: "outcomes.emit", method: "POST", summary: "Emit one synthetic recipient outcome", handler: ({ store, workspace: ws, body }) => {
    const { messageId, recipient, event } = op.parse(body);
    const message = store.getEntity<Message>(ws, provider, "message", messageId);
    if (!message || !Object.hasOwn(message.recipients, recipient)) throw new Error("Unknown SES message or recipient in workspace");
    const transition = transitions[event], previous = message.recipients[recipient]!;
    if (!(transition.from as readonly Status[]).includes(previous)) throw new Error(`Invalid SES state transition: ${previous} -> ${transition.to}`);
    message.recipients[recipient] = transition.to;
    store.setEntity(ws, provider, "message", messageId, message);
    const timestamp = new Date(store.now(ws)).toISOString();
    const diagnostic = { emailAddress: recipient, status: "5.1.1", diagnosticCode: "smtp; synthetic recipient rejection" };
    const details = event === "Delivery" ? { delivery: { timestamp, recipients: [recipient], processingTimeMillis: 0, smtpResponse: "250 synthetic" } }
      : event === "Bounce" ? { bounce: { timestamp, bounceType: "Permanent", bounceSubType: "General", feedbackId: randomUUID(), bouncedRecipients: [diagnostic] } }
      : event === "Complaint" ? { complaint: { timestamp, feedbackId: randomUUID(), complainedRecipients: [{ emailAddress: recipient }] } }
      : { deliveryDelay: { timestamp, delayType: "MailboxFull", expirationTime: new Date(store.now(ws) + 3600000).toISOString(), delayedRecipients: [{ emailAddress: recipient, status: "4.2.2", diagnosticCode: "smtp; synthetic mailbox full" }] } };
    notify(store, ws, message, event, details);
    return message;
  }}],
};
