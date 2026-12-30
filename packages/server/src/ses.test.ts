import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { describe, expect, it, vi } from "vitest";
import { AtlasStore, createStoreFromEnv, hmacSha256Hex } from "@atlas/core";
import { sesModule } from "@atlas/providers-ses/module";
import { assertSafeAtlasBind, createAtlasApp } from "./index.js";
import { createProviderRegistry } from "./providers.js";

type Credentials={accessKeyId:string;secretAccessKey:string;region:string;webhookSecret:string;fixtureToken:string};
const pause = (ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function receiver(redirect?:string) {
  const bodies: string[] = [], signatures: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      signatures.push(String(req.headers["x-atlas-synthetic-ses-signature"] ?? ""));
      if(redirect) res.writeHead(307,{location:redirect}); else res.writeHead(200);
      res.end("ok");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address(); if (!addr || typeof addr === "string") throw new Error("No receiver address");
  return { url: `http://127.0.0.1:${addr.port}/hook`, bodies, signatures, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}
function client(endpoint:string,creds:Credentials,fixtureToken=creds.fixtureToken) {
  const sdk=new SESv2Client({region:creds.region,endpoint,credentials:{accessKeyId:creds.accessKeyId,secretAccessKey:creds.secretAccessKey},maxAttempts:1});
  sdk.middlewareStack.add(next=>async args=>{
    const request=args.request as {headers?:Record<string,string>};
    if(request.headers) request.headers["x-atlas-ses-fixture-token"]=fixtureToken;
    return next(args);
  },{step:"build",name:"atlasFixtureToken"});
  return sdk;
}
const input = { FromEmailAddress: "sender@example.invalid", Destination: { ToAddresses: ["a@example.invalid", "b@example.invalid", "c@example.invalid"] }, Content: { Simple: { Subject: { Data: "Synthetic pilot" }, Body: { Text: { Data: "This is a fixture; no mail sent." } } } }, ConfigurationSetName: "pilot" };
const registry=()=>createProviderRegistry({ATLAS_EXPERIMENTAL_SES:"1"});

describe("experimental SES sandbox", () => {
  it("is default-off and cannot bind publicly even with a control token", async()=>{
    const app=createAtlasApp(new AtlasStore(),createProviderRegistry({}));
    expect((await(await app.request("/health")).json()).providers).not.toContain("ses");
    expect((await app.request("/ses/v2/email/outbound-emails",{method:"POST"})).status).toBe(404);
    expect(()=>createProviderRegistry({ATLAS_PROVIDERS:"ses"})).toThrow();
    expect(()=>assertSafeAtlasBind("0.0.0.0",{ATLAS_EXPERIMENTAL_SES:"1",ATLAS_CONTROL_TOKEN:"synthetic"})).toThrow("loopback");
    expect(()=>assertSafeAtlasBind("127.0.0.1",{ATLAS_EXPERIMENTAL_SES:"1"})).not.toThrow();
  });
  it("uses real AWS SDK protocol, synthetic-only input, exact duplicate callbacks and independent workspace tokens", async () => {
    const sink = await receiver();
    const store = new AtlasStore();
    const app = createAtlasApp(store, registry());
    const ws = store.createWorkspace("ses-pilot"), other = store.createWorkspace("ses-other");
    const creds = sesModule.issueCredentials(store, ws) as Credentials;
    const otherCreds=sesModule.issueCredentials(store, other) as Credentials;
    store.setWebhook(ws, "ses", {url: sink.url, secret: creds.webhookSecret});
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>(resolve => server.listening ? resolve() : server.once("listening", resolve));
    const addr = server.address(); if (!addr || typeof addr === "string") throw new Error("No Atlas address");
    const endpoint=`http://127.0.0.1:${addr.port}/ses`;
    const sdk=client(endpoint,creds), wrong=client(endpoint,creds,otherCreds.fixtureToken), unknown=client(endpoint,{...creds,accessKeyId:"ATLASUNKNOWN"});
    try {
      await expect(sdk.send(new SendEmailCommand({ ...input, Content: { Raw: { Data: new Uint8Array([65]) } } }))).rejects.toThrow();
      await expect(sdk.send(new SendEmailCommand({ ...input, Destination:{ToAddresses:["non-synthetic@example.com"]} }))).rejects.toThrow();
      await expect(wrong.send(new SendEmailCommand(input))).rejects.toThrow();
      await expect(unknown.send(new SendEmailCommand(input))).rejects.toThrow();
      expect(store.listEntities(ws, "ses", "message")).toHaveLength(0);
      expect(sink.bodies).toHaveLength(0);
      const response = await sdk.send(new SendEmailCommand(input));
      const id = response.MessageId!; expect(id).toBeTruthy();
      expect(store.getEntity(ws, "ses", "message", id)).toMatchObject({ recipients: { "a@example.invalid": "queued", "b@example.invalid": "queued", "c@example.invalid": "queued" } });
      expect(store.listEntities(other, "ses", "message")).toHaveLength(0);
      const state=await(await app.request(`/control/v1/workspaces/${ws.id}`)).json();
      expect(state.credentials.ses).toEqual({accessKeyId:creds.accessKeyId,region:creds.region});
      expect(state.webhooks.ses).toEqual({url:sink.url});
      const emit = sesModule.controlOps![0]!.handler;
      await expect(Promise.resolve().then(() => emit({ store, workspace: other, params: {}, body: {messageId:id,recipient:"a@example.invalid",event:"Delivery"} }))).rejects.toThrow();
      const record = (recipient: string, event: string) => emit({ store, workspace: ws, params: {}, body: { messageId:id, recipient, event } });
      await vi.waitFor(() => expect(sink.bodies).toHaveLength(1),{timeout:2000});
      const first = JSON.parse(sink.bodies[0]!); expect(JSON.parse(first.Message)).toMatchObject({eventType:"Send",mail:{messageId:id}});
      expect(first.Signature).toBeUndefined(); expect(first.SigningCertURL).toBeUndefined();
      store.setFailureRules(ws,[ {type:"webhook.delay",provider:"ses",event:"Bounce",ms:30000,count:1}, {type:"webhook.duplicate",provider:"ses",event:"Bounce",count:1} ]);
      await record("a@example.invalid","Delivery"); await record("b@example.invalid","Bounce"); await record("c@example.invalid","DeliveryDelay");
      await store.advanceClock(ws,29999);
      const bounceBodies = () => sink.bodies.filter(s => JSON.parse(JSON.parse(s).Message).eventType === "Bounce");
      expect(bounceBodies()).toHaveLength(0);
      await store.advanceClock(ws,1);
      await vi.waitFor(() => expect(bounceBodies()).toHaveLength(2),{timeout:2000});
      const [rawX,rawY] = bounceBodies(); expect(rawX).toBe(rawY);
      const x = JSON.parse(rawX!); expect(x.MessageId).not.toBe(id); expect(JSON.parse(x.Message)).toMatchObject({mail:{messageId:id},bounce:{bouncedRecipients:[{emailAddress:"b@example.invalid"}]}});
      expect(new Set(bounceBodies().map(s=>JSON.parse(s).MessageId)).size).toBe(1);
      await record("c@example.invalid","Delivery"); await record("a@example.invalid","Complaint");
      expect(store.getEntity(ws,"ses","message",id)).toMatchObject({recipients:{"a@example.invalid":"complained","b@example.invalid":"bounced","c@example.invalid":"delivered"}});
      await expect(Promise.resolve().then(() => record("b@example.invalid","Delivery"))).rejects.toThrow();
      await vi.waitFor(() => expect(sink.bodies).toHaveLength(7),{timeout:2000});
      expect(sink.bodies.map(b=>hmacSha256Hex(creds.webhookSecret,b))).toEqual(sink.signatures);
      await pause(100); expect(sink.bodies).toHaveLength(7);
    } finally { sdk.destroy(); wrong.destroy(); unknown.destroy(); store.stopRealtimeScheduler(); await new Promise<void>(resolve => server.close(() => resolve())); await sink.close(); }
  });
  it("rejects non-loopback configuration and persisted redirection, even where generic origins allow it", async()=>{
    const sink=await receiver(), redirect=await receiver(sink.url);const store=new AtlasStore();
    const app=createAtlasApp(store,registry()); const ws=store.createWorkspace("callback-policy");
    const creds=sesModule.issueCredentials(store,ws) as Credentials;
    const orig=process.env.ATLAS_CALLBACK_ORIGINS; process.env.ATLAS_CALLBACK_ORIGINS="https://example.invalid";
    try{
      const config=await app.request(`/control/v1/workspaces/${ws.id}/webhooks/ses`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({url:"https://example.invalid/hook",secret:creds.webhookSecret})});
      expect(config.status).toBe(400);
      // Simulate an old unsafe fixture using an approved *generic* origin; SES must refuse to send.
      ws.webhooks.ses={url:"https://example.invalid/hook",secret:creds.webhookSecret};
      const unsafe=store.scheduleWebhook(ws,"ses","Send",{fixture:true})[0]!;
      await expect.poll(()=>unsafe.status).toBe("failed");
      expect(unsafe.error).toContain("literal loopback");
      store.setWebhook(ws,"ses",{url:redirect.url,secret:creds.webhookSecret});
      const attempted=store.scheduleWebhook(ws,"ses","Send",{fixture:true})[0]!;
      await expect.poll(()=>attempted.status).toBe("failed");
      expect(redirect.bodies).toHaveLength(1);expect(sink.bodies).toHaveLength(0);
    } finally{if(orig===undefined) delete process.env.ATLAS_CALLBACK_ORIGINS; else process.env.ATLAS_CALLBACK_ORIGINS=orig;store.stopRealtimeScheduler();await redirect.close();await sink.close();}
  });
  it("never dispatches pending persisted SES jobs when experimental flag is disabled after restart",async()=>{
    const sink=await receiver();const env={ATLAS_STORE:"sqlite",ATLAS_SQLITE_PATH:path.join(mkdtempSync(path.join(tmpdir(),"atlas-ses-fixture-")),"fixture.sqlite")};
    const first=createStoreFromEnv(env);createAtlasApp(first.store,registry());
    try{
      const ws=first.store.createWorkspace("disabled-after-restart","realtime");const creds=sesModule.issueCredentials(first.store,ws) as Credentials;
      first.store.setWebhook(ws,"ses",{url:sink.url,secret:creds.webhookSecret});
      first.store.setFailureRules(ws,[{type:"webhook.delay",provider:"ses",ms:200,count:1}]);
      first.store.scheduleWebhook(ws,"ses","Send",{fixture:true});
    }finally{first.store.stopRealtimeScheduler();first.sqlite!.close();}
    const second=createStoreFromEnv(env);createAtlasApp(second.store,createProviderRegistry({}));
    try{await expect.poll(()=>second.store.getWorkspace("disabled-after-restart").scheduledWebhooks[0]!.status,{timeout:2000}).toBe("failed");expect(sink.bodies).toHaveLength(0);}
    finally{second.store.stopRealtimeScheduler();second.sqlite!.close();await sink.close();}
  });
});
