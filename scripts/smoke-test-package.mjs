import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(repoRoot, "dist-atlas-engine");
const expectedVersion = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
const published = JSON.parse(readFileSync(path.join(distDir, "package.json"), "utf8"));
if (published.version !== expectedVersion) {
  throw new Error(`built version ${published.version} does not match root ${expectedVersion}`);
}
const refType = process.env.GITHUB_REF_TYPE;
const refName = process.env.GITHUB_REF_NAME;
if (refType === "tag" && refName !== `v${expectedVersion}`) {
  throw new Error(`release tag ${refName} does not match package version v${expectedVersion}`);
}

const packed = JSON.parse(execFileSync("npm", ["pack", "--json"], {
  cwd: distDir,
  encoding: "utf8",
  shell: process.platform === "win32",
}));
const tarball = path.join(distDir, packed[0].filename);
const names = new Set(packed[0].files.map((file) => file.path));
for (const required of ["atlas.js", "package.json", "README.md", "LICENSE", "site/index.html", "docs/CONSUMER_GUIDE.md"]) {
  if (!names.has(required)) throw new Error(`published package is missing ${required}`);
}
if ([...names].some((name) => name.includes(".env") || name.includes("node_modules") || name.startsWith("data/"))) {
  throw new Error("published package contains a forbidden path");
}

const temp = mkdtempSync(path.join(tmpdir(), "atlas-package-"));
let child;
let callbackServer;
// The test intentionally kills and restarts the same endpoint. Disable client
// keep-alive so requests never reuse sockets from the terminated process.
const request = (url, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set("connection", "close");
  return fetch(url, { ...init, headers });
};
try {
  execFileSync("npm", ["init", "-y"], { cwd: temp, stdio: "ignore", shell: process.platform === "win32" });
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
    cwd: temp,
    stdio: "ignore",
    shell: process.platform === "win32",
  });
  const port = await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") return reject(new Error("unable to reserve port"));
      const selected = address.port;
      probe.close((error) => error ? reject(error) : resolve(selected));
    });
  });
  const entry = path.join(temp, "node_modules", "atlas-engine", "atlas.js");
  const base = `http://127.0.0.1:${port}`;
  const cliEnv = { ...process.env, ATLAS_URL: base, ATLAS_PORT: String(port), ATLAS_HOST: "127.0.0.1", ATLAS_EXPERIMENTAL_SES: "0", ATLAS_CONTROL_TOKEN: "atlas-package-test-token", ATLAS_STORE: "sqlite", ATLAS_SQLITE_PATH: path.join(temp, "fixture.sqlite") };
  function runCli(...args) {
    return execFileSync(process.execPath, [entry, ...args], { cwd: temp, env: cliEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
  async function start() {
    child = spawn(process.execPath, [entry, "serve"], { cwd: temp, env: cliEnv, stdio: ["ignore", "pipe", "pipe"] });
    let lastError;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const response = await request(`${base}/health`);
        if (response.ok) return response.json();
      } catch (error) { lastError = error; }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`packaged server did not become ready: ${lastError ?? "unknown error"}`);
  }
  const health = await start();
  if (health.version !== expectedVersion) throw new Error(`health reports ${health.version}, expected ${expectedVersion}`);
  if (health.providers.includes("ses")) throw new Error("experimental SES was enabled without opt-in");
  const landing = await request(`http://127.0.0.1:${port}/`);
  if (!landing.ok || !(await landing.text()).includes("Atlas")) throw new Error("packaged landing page is unavailable");
  const docs = await request(`http://127.0.0.1:${port}/docs/TECH.md`);
  if (!docs.ok || !(await docs.text()).includes("Technical")) throw new Error("packaged technical docs are unavailable");
  // Exercise the actual installed CLI and a fresh database; never production data.
  const one = JSON.parse(runCli("workspace", "create", "smoke-keep"));
  const two = JSON.parse(runCli("workspace", "create", "smoke-dispose"));
  if (one.id !== "smoke-keep" || two.id !== "smoke-dispose") throw new Error("packaged workspace creation failed");
  const a = JSON.parse(runCli("creds", "razorpay", one.id));
  const b = JSON.parse(runCli("creds", "razorpay", two.id));
  if (a.keyId === b.keyId) throw new Error("packaged workspace credential collision");
  for (const [creds, receipt] of [[a, "fixture-a"], [b, "fixture-b"]]) {
    const response = await request(`${base}/razorpay/v1/orders`, { method: "POST", headers: { authorization: "Basic " + Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString("base64"), "content-type": "application/json" }, body: JSON.stringify({ amount: 1000, currency: "INR", receipt }) });
    if (!response.ok || (await response.json()).receipt !== receipt) throw new Error("packaged consumer order failed");
  }
  const boot = runCli("bootstrap", one.id);
  const bootAgain = runCli("bootstrap", one.id);
  if (!boot.includes(a.keyId) || !bootAgain.includes(a.keyId)) throw new Error("bootstrap failed to retain credentials");
  runCli("workspace", "reset", two.id);
  // Abruptly terminate only this disposable test child; Linux must exercise the
  // same loss-of-graceful-shutdown case as Windows. No persistence sleep.
  child.kill("SIGKILL");
  await Promise.race([once(child, "exit"), new Promise((_, reject) => setTimeout(() => reject(new Error("packaged server shutdown timeout")), 5000))]);
  await start();
  const recovered = JSON.parse(runCli("workspace", "get", one.id));
  if (recovered.id !== one.id || recovered.credentials.razorpay.keyId !== a.keyId || recovered.credentials.razorpay.keySecret) throw new Error("packaged survivor did not restore or exposed its secret");
  const removed = await request(`${base}/control/v1/workspaces/${two.id}`, {headers: {"x-atlas-token": cliEnv.ATLAS_CONTROL_TOKEN}});
  if (removed.status !== 404) throw new Error("disposed packaged workspace resurrected");
  const received = [];
  callbackServer = createHttpServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => { received.push({ at: Date.now(), event: JSON.parse(body).event }); res.end("ok"); });
  });
  callbackServer.listen(0, "127.0.0.1");
  await once(callbackServer, "listening");
  const realtime = JSON.parse(runCli("workspace", "create", "smoke-realtime", "--realtime"));
  if (realtime.clockMode !== "realtime") throw new Error("packaged realtime CLI flag ignored");
  const realtimeCreds = JSON.parse(runCli("creds", "razorpay", realtime.id));
  const control = async (suffix, body, method="POST") => {
    const response = await request(`${base}/control/v1/workspaces/${realtime.id}/${suffix}`, {method,headers:{"x-atlas-token":cliEnv.ATLAS_CONTROL_TOKEN,"content-type":"application/json"},body:JSON.stringify(body)});
    if (!response.ok) throw new Error(`realtime control ${suffix} failed: ${response.status}`);
    return response.json();
  };
  await control("webhooks/razorpay",{url:`http://127.0.0.1:${callbackServer.address().port}/hook`,secret:realtimeCreds.webhookSecret},"PUT");
  await control("failures",{rules:[{type:"webhook.delay",provider:"razorpay",event:"payment.captured",ms:350,count:1}]});
  const orderResponse = await request(`${base}/razorpay/v1/orders`,{method:"POST",headers:{authorization:"Basic "+Buffer.from(`${realtimeCreds.keyId}:${realtimeCreds.keySecret}`).toString("base64"),"content-type":"application/json"},body:JSON.stringify({amount:1000,receipt:"realtime-test"})});
  if (!orderResponse.ok) throw new Error("realtime fixture order failed");
  const order = await orderResponse.json();
  const startedAt = Date.now();
  await control(`razorpay/orders/${order.id}/pay`,{});
  // No Atlas requests during the wait; delivery must be automatic.
  for (let n=0; n<40 && !received.some(item=>item.event==="payment.captured"); n++) await new Promise(resolve=>setTimeout(resolve,100));
  const captured=received.filter(item=>item.event==="payment.captured");
  if (captured.length!==1 || captured[0].at-startedAt<350) throw new Error("packaged realtime callback missing, early, or duplicated");
  console.log(`atlas-engine ${expectedVersion} package smoke passed on ${process.platform}`);
} finally {
  if (callbackServer) await new Promise(resolve=>callbackServer.close(()=>resolve()));
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([
      once(child, "exit"),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }
  rmSync(tarball, { force: true });
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}


