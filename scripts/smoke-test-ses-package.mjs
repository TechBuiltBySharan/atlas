// Opt-in local-only SES proof against the actual packed executable; AWS SDK is a dev-only dependency.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const require=createRequire(path.join(root,"packages/server/package.json"));
const {SESv2Client,SendEmailCommand}=require("@aws-sdk/client-sesv2");
const dist=path.join(root,"dist-atlas-engine"), temp=mkdtempSync(path.join(tmpdir(),"atlas-ses-package-"));
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let tarball,child,sink,sdk;
try{
  const packed=JSON.parse(execFileSync("npm",["pack","--json"],{cwd:dist,encoding:"utf8",shell:process.platform==="win32"}));
  tarball=path.join(dist,packed[0].filename);
  execFileSync("npm",["init","-y"],{cwd:temp,stdio:"ignore",shell:process.platform==="win32"});
  execFileSync("npm",["install","--ignore-scripts","--no-audit","--no-fund",tarball],{cwd:temp,stdio:"ignore",shell:process.platform==="win32"});
  const probe=createServer();probe.listen(0,"127.0.0.1");await once(probe,"listening");const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const base=`http://127.0.0.1:${port}`,token="synthetic-package-control-token";
  const env={...process.env,ATLAS_HOST:"127.0.0.1",ATLAS_PORT:String(port),ATLAS_EXPERIMENTAL_SES:"1",ATLAS_PROVIDERS:"ses",ATLAS_CONTROL_TOKEN:token,ATLAS_STORE:"memory"};
  child=spawn(process.execPath,[path.join(temp,"node_modules/atlas-engine/atlas.js"),"serve"],{cwd:temp,env,stdio:["ignore","pipe","pipe"]});
  let health;
  for(let n=0;n<40;n++){try{const r=await fetch(`${base}/health`);if(r.ok){health=await r.json();break;}}catch{}await wait(250);}
  if(!health?.providers.includes("ses")) throw new Error("packaged SES not enabled");
  const control=async (suffix,body,method="POST")=>{
    const response=await fetch(`${base}/control/v1/${suffix}`,{method,headers:{"content-type":"application/json","x-atlas-token":token},...(body===undefined?{}:{body:JSON.stringify(body)})});
    if(!response.ok)throw new Error(`fixture control failed (${response.status}): ${suffix}`);return response.json();
  };
  const id="ses-package-fixture";await control("workspaces",{id});
  const creds=await control(`workspaces/${id}/credentials/ses`,{});
  const seen=[];
  sink=createServer((req,res)=>{let body="";req.on("data",chunk=>body+=chunk);req.on("end",()=>{seen.push({body,signature:req.headers["x-atlas-synthetic-ses-signature"]});res.end("ok");});});
  sink.listen(0,"127.0.0.1");await once(sink,"listening");
  await control(`workspaces/${id}/webhooks/ses`,{url:`http://127.0.0.1:${sink.address().port}/hook`,secret:creds.webhookSecret},"PUT");
  sdk=new SESv2Client({endpoint:`${base}/ses`,region:creds.region,credentials:{accessKeyId:creds.accessKeyId,secretAccessKey:creds.secretAccessKey},maxAttempts:1});
  sdk.middlewareStack.add(next=>async args=>{args.request.headers["x-atlas-ses-fixture-token"]=creds.fixtureToken;return next(args);},{step:"build",name:"fixtureToken"});
  const sent=await sdk.send(new SendEmailCommand({FromEmailAddress:"sender@example.invalid",Destination:{ToAddresses:["recipient@example.invalid"]},Content:{Simple:{Subject:{Data:"Synthetic"},Body:{Text:{Data:"No real email"}}}}}));
  if(!sent.MessageId)throw new Error("SDK did not receive fixture ID");
  await control(`workspaces/${id}/failures`,{rules:[{type:"webhook.delay",provider:"ses",event:"Bounce",ms:200,count:1},{type:"webhook.duplicate",provider:"ses",event:"Bounce",count:1}]});
  await control(`workspaces/${id}/providers/ses/ops/outcomes.emit`,{messageId:sent.MessageId,recipient:"recipient@example.invalid",event:"Bounce"});
  const bounces=()=>seen.filter(item=>JSON.parse(JSON.parse(item.body).Message).eventType==="Bounce");
  await control(`workspaces/${id}/clock/advance`,{ms:199});if(bounces().length!==0)throw new Error("premature bounce");
  await control(`workspaces/${id}/clock/advance`,{ms:1});for(let n=0;n<40&&seen.length<3;n++)await wait(100);
  if(seen.length!==3||bounces().length!==2||bounces()[0].body!==bounces()[1].body)throw new Error("missing or nonidentical callbacks");
  for(const item of seen){const envelope=JSON.parse(item.body);if(envelope.Signature||envelope.SigningCertURL||JSON.parse(envelope.Message).mail.messageId!==sent.MessageId||createHmac("sha256",creds.webhookSecret).update(item.body).digest("hex")!==item.signature)throw new Error("invalid synthetic callback");}
  const ws=await control(`workspaces/${id}`,undefined,"GET");if(ws.credentials.ses.fixtureToken||ws.credentials.ses.secretAccessKey||ws.webhooks.ses.secret)throw new Error("fixture credentials exposed");
  await wait(100);if(seen.length!==3)throw new Error("unexpected extra delivery");
  console.log("atlas-engine packaged experimental SES SDK smoke passed (synthetic loopback only)");
}finally{
  sdk?.destroy();if(sink)await new Promise(resolve=>sink.close(()=>resolve()));
  if(child&&child.exitCode===null){child.kill("SIGTERM");await Promise.race([once(child,"exit"),wait(3000)]);}
  if(tarball)rmSync(tarball,{force:true});rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
