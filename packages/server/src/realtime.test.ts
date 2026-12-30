import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { AtlasStore, createStoreFromEnv } from "@atlas/core";

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function receiver() {
  const received: { at: number; label: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => { received.push({ at: Date.now(), label: JSON.parse(body).label }); res.end("ok"); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("fixture receiver not listening");
  return { received, url:`http://127.0.0.1:${addr.port}/hook`, close:()=>new Promise<void>(resolve=>server.close(()=>resolve())) };
}
function configure(store: AtlasStore,id:string,url:string,mode:"virtual"|"realtime"="realtime") {
  const ws=store.createWorkspace(id,mode);
  store.setWebhook(ws,"razorpay",{url,secret:"synthetic-hook-secret"});
  return ws;
}
function sqliteEnv() {
  return {ATLAS_STORE:"sqlite",ATLAS_SQLITE_PATH:path.join(mkdtempSync(path.join(tmpdir(),"atlas-realtime-fixture-")),"fixture.sqlite")};
}
describe("realtime webhook scheduler",()=>{
  it("delivers at wall-clock due time without requests, re-arms earlier due work, and preserves deliberate duplicates",async()=>{
    const sink=await receiver(); const store=new AtlasStore();
    try {
      const ws=configure(store,"realtime",sink.url);
      store.setFailureRules(ws,[{type:"webhook.delay",provider:"razorpay",ms:300,count:1,event:"late"},{type:"webhook.delay",provider:"razorpay",ms:100,count:1,event:"early"},{type:"webhook.duplicate",provider:"razorpay",count:1,event:"early"}]);
      const late=store.scheduleWebhook(ws,"razorpay","late",{label:"late"})[0]!;
      const early=store.scheduleWebhook(ws,"razorpay","early",{label:"early"});
      expect(sink.received).toHaveLength(0);
      await expect.poll(()=>sink.received.length,{timeout:2000}).toBe(3);
      expect(sink.received.map(x=>x.label)).toEqual(["early","early","late"]);
      expect(sink.received[0]!.at).toBeGreaterThanOrEqual(early[0]!.dueAt);
      expect(sink.received[2]!.at).toBeGreaterThanOrEqual(late.dueAt);
      await expect.poll(()=>[...early,late].map(x=>x.status)).toEqual(["delivered","delivered","delivered"]);
      await wait(100); expect(sink.received).toHaveLength(3);
    } finally {store.stopRealtimeScheduler(); await sink.close();}
  });
  it("does not deliver virtual delayed jobs until explicit clock advance, or deleted realtime jobs",async()=>{
    const sink=await receiver(); const store=new AtlasStore();
    try {
      const virtual=configure(store,"virtual",sink.url,"virtual"), realtime=configure(store,"delete-me",sink.url);
      for (const ws of [virtual,realtime]) {
        store.setFailureRules(ws,[{type:"webhook.delay",provider:"razorpay",ms:80,count:1}]);
        store.scheduleWebhook(ws,"razorpay","evt",{label:ws.id});
      }
      store.deleteWorkspace(realtime.id);
      await wait(150); expect(sink.received).toHaveLength(0);
      await store.advanceClock(virtual,80); expect(sink.received.map(x=>x.label)).toEqual(["virtual"]);
    } finally {store.stopRealtimeScheduler(); await sink.close();}
  });
  it("restores a pending SQLite job after restart, persists delivery with no requests and never replays it again",async()=>{
    const sink=await receiver(); const env=sqliteEnv();
    const first=createStoreFromEnv(env);
    try{
      const ws=configure(first.store,"persisted",sink.url);
      first.store.setFailureRules(ws,[{type:"webhook.delay",provider:"razorpay",ms:400,count:1}]);
      first.store.scheduleWebhook(ws,"razorpay","evt",{label:"pending"});
    } finally {first.store.stopRealtimeScheduler(); first.sqlite!.close();}
    const second=createStoreFromEnv(env);
    try {
      await expect.poll(()=>second.store.getWorkspace("persisted").scheduledWebhooks[0]!.status,{timeout:2000}).toBe("delivered");
      expect(sink.received.map(x=>x.label)).toEqual(["pending"]);
    } finally {second.store.stopRealtimeScheduler(); second.sqlite!.close();}
    const third=createStoreFromEnv(env);
    try {
      expect(third.store.getWorkspace("persisted").scheduledWebhooks[0]!.status).toBe("delivered");
      await wait(100); expect(sink.received).toHaveLength(1);
    } finally {third.store.stopRealtimeScheduler(); third.sqlite!.close(); await sink.close();}
  });
  it("marks a persisted in-flight claim as unknown after restart instead of replaying it",async()=>{
    const sink=await receiver(); const env=sqliteEnv();const first=createStoreFromEnv(env);
    try {
      const ws=configure(first.store,"uncertain",sink.url);
      first.store.setFailureRules(ws,[{type:"webhook.delay",provider:"razorpay",ms:100,count:1}]);
      const job=first.store.scheduleWebhook(ws,"razorpay","evt",{label:"unknown"})[0]!;
      job.status="sending"; job.attempts=1;
      first.sqlite!.saveWorkspace(ws);
    } finally {first.store.stopRealtimeScheduler(); first.sqlite!.close();}
    const second=createStoreFromEnv(env);
    try {
      const job=second.store.getWorkspace("uncertain").scheduledWebhooks[0]!;
      expect(job.status).toBe("failed"); expect(job.error).toContain("outcome unknown");
      await wait(200); expect(sink.received).toHaveLength(0);
    } finally {second.store.stopRealtimeScheduler(); second.sqlite!.close(); await sink.close();}
  });
  it("does not make a callback when durable claim persistence fails",async()=>{
    const sink=await receiver(); const store=new AtlasStore(undefined,ws=>{
      if(ws.scheduledWebhooks.some(job=>job.status==="sending")) throw new Error("synthetic DB unavailable");
    });
    try {
      const ws=configure(store,"no-claim",sink.url);
      const job=store.scheduleWebhook(ws,"razorpay","evt",{label:"must-not-send"})[0]!;
      await expect.poll(()=>job.status).toBe("failed");
      expect(job.error).toContain("callback not attempted");
      await wait(50); expect(sink.received).toHaveLength(0);
    } finally {store.stopRealtimeScheduler();await sink.close();}
  });
});
