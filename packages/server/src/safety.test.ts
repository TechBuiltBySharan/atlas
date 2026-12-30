import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AtlasStore, fetchAtlasCallback, validateCallbackUrl } from "@atlas/core";
import { assertSafeAtlasBind, createAtlasApp } from "./index.js";

const json = (body:unknown) => ({ method:"POST", headers: {"content-type":"application/json"}, body:JSON.stringify(body) });
afterEach(() => vi.unstubAllEnvs());

describe("local-only Atlas safeguards",()=>{
  it("requires an explicit control token for a non-loopback listener",()=>{
    expect(()=>assertSafeAtlasBind("0.0.0.0",{})).toThrow("ATLAS_CONTROL_TOKEN");
    expect(()=>assertSafeAtlasBind("127.0.0.1",{})).not.toThrow();
    expect(()=>assertSafeAtlasBind("0.0.0.0",{ATLAS_CONTROL_TOKEN:"synthetic-local-token"})).not.toThrow();
  });
  it("honors control token and blocks untrusted browser origins without granting a wildcard",async()=>{
    vi.stubEnv("ATLAS_CONTROL_TOKEN","synthetic-local-token");
    vi.stubEnv("ATLAS_CORS_ORIGINS","");
    const app=createAtlasApp();
    const noAuth=await app.request("/control/v1/workspaces");
    expect(noAuth.status).toBe(401);
    const accepted=await app.request("/control/v1/workspaces",{headers:{"x-atlas-token":"synthetic-local-token"}});
    expect(accepted.status).toBe(200);
    const denied=await app.request("/control/v1/workspaces",{headers:{"x-atlas-token":"synthetic-local-token",origin:"https://untrusted.example"}});
    expect(denied.status).toBe(403);
    expect(denied.headers.has("access-control-allow-origin")).toBe(false);
    const preflight=await app.request("/razorpay/v1/checkout/complete",{method:"OPTIONS",headers:{origin:"http://127.0.0.1:3000","access-control-request-method":"POST","access-control-request-headers":"content-type"}});
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:3000");
  });
  it("keeps simulated secrets out of workspace inspection; provisioning omits internal Flow private key",async()=>{
    const app=createAtlasApp();
    await app.request("/control/v1/workspaces",json({id:"pilot-safe"}));
    const rzp=await (await app.request("/control/v1/workspaces/pilot-safe/credentials/razorpay",json({}))).json();
    const wa=await (await app.request("/control/v1/workspaces/pilot-safe/credentials/whatsapp",json({}))).json();
    expect(wa.flowsPrivateKeyPem).toBeUndefined();
    expect(wa.flowsPublicKeyPem).toBeTruthy();
    await app.request("/control/v1/workspaces/pilot-safe/webhooks/razorpay",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({url:"http://127.0.0.1:3000/hook",secret:"simulated-webhook-secret"})});
    const state=await (await app.request("/control/v1/workspaces/pilot-safe")).json();
    expect(state.credentials.razorpay).toEqual({keyId:rzp.keyId});
    expect(state.credentials.whatsapp.accessToken).toBeUndefined();
    expect(state.credentials.whatsapp.appSecret).toBeUndefined();
    expect(state.webhooks.razorpay.secret).toBeUndefined();
    const explicit=await (await app.request("/control/v1/workspaces/pilot-safe/credentials/razorpay")).json();
    expect(explicit).toEqual(rzp);
  });
  it("validates callbacks against loopback and explicit origins",()=>{
    expect(()=>validateCallbackUrl("https://outside.example/hook",{})).toThrow("not allowed");
    expect(()=>validateCallbackUrl("http://127.0.0.1:3000/hook",{})).not.toThrow();
    expect(()=>validateCallbackUrl("http://fixture:3000/hook",{ATLAS_CALLBACK_ORIGINS:"http://fixture:3000"})).not.toThrow();
    expect(()=>validateCallbackUrl("file:///tmp/test",{})).toThrow("not allowed");
    expect(()=>validateCallbackUrl("http://user:secret@127.0.0.1/hook",{})).toThrow("not allowed");
  });
  it("does not follow redirects and times out a slow synthetic callback",async()=>{
    let reached=0;
    const server=createServer((req,res)=>{
      if(req.url==="/redirect"){res.writeHead(302,{location:"/target"});res.end();return;}
      if(req.url==="/target"){reached++;res.end("ok");return;}
      // Keep the synthetic response pending until the client's abort.
      // Do not write a response; client abort closes its connection.
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const addr=server.address();if(!addr||typeof addr==="string")throw new Error("test server not listening");
    const base=`http://127.0.0.1:${addr.port}`;
    try{
      await expect(fetchAtlasCallback(base+"/redirect",{method:"POST"},{ATLAS_CALLBACK_TIMEOUT_MS:"1000"})).rejects.toThrow();
      expect(reached).toBe(0);
      await expect(fetchAtlasCallback(base+"/slow",{method:"POST"},{ATLAS_CALLBACK_TIMEOUT_MS:"100"})).rejects.toMatchObject({ name: "TimeoutError" });
      expect(reached).toBe(0);
    }finally{
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  });
});
