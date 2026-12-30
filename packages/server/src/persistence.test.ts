import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createStoreFromEnv } from "@atlas/core";
import { attachSqlitePersistence, createAtlasApp } from "./index.js";

const envForFixture=()=>({ATLAS_STORE:"sqlite",ATLAS_SQLITE_PATH:path.join(mkdtempSync(path.join(tmpdir(),"atlas-ack-fixture-")),"fixture.sqlite")});
const json=(body:unknown,method="POST")=>({method,headers:{"content-type":"application/json"},body:JSON.stringify(body)});

describe("SQLite HTTP acknowledgement",()=>{
  it("persists newly created credentials and deletion before responding, without a graceful shutdown or debounce",async()=>{
    const env=envForFixture(), first=createStoreFromEnv(env);
    const app=createAtlasApp(first.store);attachSqlitePersistence(app,first.store,first.sqlite!);
    try {
      expect((await app.request("/control/v1/workspaces",json({id:"keep"}))).status).toBe(201);
      const issued=await app.request("/control/v1/workspaces/keep/credentials/razorpay",json({}));expect(issued.status).toBe(200);const credentials=await issued.json();
      expect((await app.request("/control/v1/workspaces",json({id:"dispose"}))).status).toBe(201);
      expect((await app.request("/control/v1/workspaces/dispose",{method:"DELETE"})).status).toBe(200);
      // Independent reader while the first store remains open; no explicit save or sleep.
      const reopened=createStoreFromEnv(env);
      try{expect(reopened.store.listWorkspaces().map(ws=>ws.id)).toEqual(["keep"]);expect(reopened.store.getWorkspace("keep").credentials.razorpay).toEqual(credentials);}
      finally{reopened.sqlite!.close();}
    }finally{first.sqlite!.close();}
  });
  it("returns sanitized 503 and rolls back a partly attempted multi-workspace save",async()=>{
    const env=envForFixture(), first=createStoreFromEnv(env);
    first.store.createWorkspace("original");first.sqlite!.saveAll(first.store);
    const app=createAtlasApp(first.store);attachSqlitePersistence(app,first.store,first.sqlite!);
    const save=first.sqlite!.saveWorkspace.bind(first.sqlite!);
    const spy=vi.spyOn(first.sqlite!,"saveWorkspace").mockImplementation(ws=>{
      if(ws.id==="second") throw new Error("fixture DB failure with sensitive dummy marker");
      return save(ws);
    });
    try{
      first.store.issueRazorpayCredentials(first.store.getWorkspace("original"));
      const response=await app.request("/control/v1/workspaces",json({id:"second"}));
      expect(response.status).toBe(503);expect(await response.json()).toEqual({error:"Unable to persist Atlas workspace state"});
      const reopened=createStoreFromEnv(env);
      try{expect(reopened.store.listWorkspaces().map(ws=>ws.id)).toEqual(["original"]);expect(reopened.store.getWorkspace("original").credentials.razorpay).toBeUndefined();}
      finally{reopened.sqlite!.close();}
    } finally{spy.mockRestore();first.sqlite!.close();}
  });
});
