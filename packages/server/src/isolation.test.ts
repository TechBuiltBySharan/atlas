import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { AtlasStore, createStoreFromEnv, hmacSha256Hex } from "@atlas/core";
import { createAtlasApp } from "./index.js";

const json = (body: unknown, method = "POST", headers: Record<string, string> = {}) => ({
  method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
const basic = (keyId: string, keySecret: string) => ({
  authorization: "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64"),
});
const bearer = (accessToken: string) => ({ authorization: `Bearer ${accessToken}` });

async function callback() {
  const records: { body: string; signature: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      records.push({body: Buffer.concat(chunks).toString("utf8"), signature: String(req.headers["x-razorpay-signature"] ?? "")});
      res.end("ok");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("callback not listening");
  return { records, url: `http://127.0.0.1:${addr.port}/hook`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe("Atlas workspace isolation", () => {
  it("routes simultaneous independent workspaces and their signed callbacks", async () => {
    const store = new AtlasStore();
    const app = createAtlasApp(store);
    const ws = ["pilot-a","pilot-b"].map(id => store.createWorkspace(id));
    const creds = ws.map(w => store.issueRazorpayCredentials(w));
    expect(creds[0]!.keyId).not.toBe(creds[1]!.keyId);
    const receivers = await Promise.all([callback(), callback()]);
    try {
      for (let i = 0; i < ws.length; i++) store.setWebhook(ws[i]!, "razorpay", { url: receivers[i]!.url, secret: creds[i]!.webhookSecret });
      const orders = await Promise.all(creds.map(async (c, i) => {
        const response = await app.request("/razorpay/v1/orders",json({amount:1000+i,currency:"INR",receipt:`pilot-${i}`}, "POST", basic(c.keyId,c.keySecret)));
        expect(response.status).toBe(200);
        const order = await response.json();
        expect(order.amount).toBe(1000+i);
        return order;
      }));
      const checkout = await Promise.all(creds.map((c, i) =>
        app.request("/razorpay/v1/checkout/complete",json({key:c.keyId,order_id:orders[i]!.id}))));
      expect(checkout.map(r=>r.status)).toEqual([200,200]);
      await expect.poll(() => receivers.map(receiver => receiver.records.filter(record=>JSON.parse(record.body).event === "payment.captured").length)).toEqual([1,1]);
      for (let i=0;i<ws.length;i++) {
        const capture = receivers[i]!.records.find(record=>JSON.parse(record.body).event === "payment.captured")!;
        expect(JSON.parse(capture.body).payload.payment.entity.amount).toBe(1000+i);
        expect(capture.signature).toBe(hmacSha256Hex(creds[i]!.webhookSecret,capture.body));
        const r = await app.request(`/razorpay/v1/orders/${orders[i]!.id}`,{headers:basic(creds[i]!.keyId,creds[i]!.keySecret)});
        expect((await r.json()).status).toBe("paid");
      }
      const invalid = await app.request("/razorpay/v1/orders",json({amount:1000}, "POST", basic(creds[0]!.keyId,"invalid-synthetic-secret")));
      expect(invalid.status).toBe(401);
    } finally {
      await Promise.all(receivers.map(r=>r.close()));
    }
  });

  it("keeps existing duplicate legacy Razorpay key IDs valid with distinct secrets without guessing on key-only checkout", async () => {
    const store = new AtlasStore();
    const a=store.createWorkspace("legacy-a"); const b=store.createWorkspace("legacy-b");
    const legacyKey="rzp_test_atlas_1";
    // Old SQLite payload shape: no rewrite or migration of issued values.
    a.credentials.razorpay={keyId:legacyKey,keySecret:"legacy-synthetic-a",webhookSecret:"legacy-hook-a"};
    b.credentials.razorpay={keyId:legacyKey,keySecret:"legacy-synthetic-b",webhookSecret:"legacy-hook-b"};
    const app=createAtlasApp(store);
    const response=await app.request("/razorpay/v1/orders",json({amount:1000}, "POST", basic(legacyKey,"legacy-synthetic-b")));
    expect(response.status).toBe(200);
    const order=await response.json();
    expect(store.listEntities(a,"razorpay","order")).toHaveLength(0);
    expect(store.listEntities(b,"razorpay","order")).toHaveLength(1);
    expect((await app.request("/razorpay/v1/checkout/complete", json({key:legacyKey,order_id:order.id}))).status).toBe(401);
    const fresh=store.issueRazorpayCredentials(b);
    expect((await app.request("/razorpay/v1/checkout/complete",json({key:fresh.keyId,order_id:order.id}))).status).toBe(200);
  });

  it("issues unique WhatsApp identities and rejects duplicate overrides", async () => {
    const store = new AtlasStore();
    const a=store.createWorkspace("wa-a"), b=store.createWorkspace("wa-b");
    const x=store.issueWhatsAppCredentials(a), y=store.issueWhatsAppCredentials(b);
    expect(x.phoneNumberId).not.toBe(y.phoneNumberId);
    expect(x.wabaId).not.toBe(y.wabaId);
    expect(x.accessToken).not.toBe(y.accessToken);
    const app=createAtlasApp(store);
    const replies=await Promise.all([x,y].map(c=>app.request(`/whatsapp/v22.0/${c.wabaId}/message_templates`,
      json({name:"test_template",language:"en"}, "POST", bearer(c.accessToken)))));
    expect(replies.map(r=>r.status)).toEqual([200,200]);
    const matches=await Promise.all([x,y].map(c=>app.request(`/whatsapp/v22.0/${c.phoneNumberId}`,{headers:bearer(c.accessToken)})));
    expect(matches.map(r=>r.status)).toEqual([200,200]);
    expect(store.listEntities(a,"whatsapp","template")).toHaveLength(1);
    expect(store.listEntities(b,"whatsapp","template")).toHaveLength(1);
    expect(()=>store.issueWhatsAppCredentials(b,{phoneNumberId:x.phoneNumberId})).toThrow("already assigned");
    expect((await app.request(`/whatsapp/v22.0/${y.wabaId}/message_templates`, {headers:bearer("invalid")})).status).toBe(401);
  });

  it("deleting one synthetic SQLite workspace does not resurrect it or remove its neighbor", async () => {
    const dir=mkdtempSync(path.join(tmpdir(),"atlas-pilot-sqlite-fixture-"));
    const env={ATLAS_STORE:"sqlite",ATLAS_SQLITE_PATH:path.join(dir,"isolated.sqlite")};
    const first=createStoreFromEnv(env);
    const keep=first.store.createWorkspace("keep");
    first.store.issueRazorpayCredentials(keep);
    first.store.createWorkspace("gone");
    first.sqlite!.saveAll(first.store);
    try{
      const app=createAtlasApp(first.store);
      expect((await app.request("/control/v1/workspaces/gone",{method:"DELETE"})).status).toBe(200);
      // No subsequent saveAll is needed for an acknowledged deletion.
    } finally {first.sqlite!.close()}
    const second=createStoreFromEnv(env);
    try{
      expect(second.store.listWorkspaces().map(ws=>ws.id)).toEqual(["keep"]);
      expect(second.store.getWorkspace("keep").credentials).toEqual(keep.credentials);
    } finally {second.sqlite!.close()}
  });
});
