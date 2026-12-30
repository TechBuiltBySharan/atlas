import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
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
  const cliEnv = { ...process.env, ATLAS_URL: base, ATLAS_PORT: String(port), ATLAS_HOST: "127.0.0.1", ATLAS_CONTROL_TOKEN: "atlas-package-test-token", ATLAS_STORE: "sqlite", ATLAS_SQLITE_PATH: path.join(temp, "fixture.sqlite") };
  function runCli(...args) {
    return execFileSync(process.execPath, [entry, ...args], { cwd: temp, env: cliEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
  async function start() {
    child = spawn(process.execPath, [entry, "serve"], { cwd: temp, env: cliEnv, stdio: ["ignore", "pipe", "pipe"] });
    let lastError;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const response = await fetch(`${base}/health`);
        if (response.ok) return response.json();
      } catch (error) { lastError = error; }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`packaged server did not become ready: ${lastError ?? "unknown error"}`);
  }
  const health = await start();
  if (health.version !== expectedVersion) throw new Error(`health reports ${health.version}, expected ${expectedVersion}`);
  const landing = await fetch(`http://127.0.0.1:${port}/`);
  if (!landing.ok || !(await landing.text()).includes("Atlas")) throw new Error("packaged landing page is unavailable");
  const docs = await fetch(`http://127.0.0.1:${port}/docs/TECH.md`);
  if (!docs.ok || !(await docs.text()).includes("Technical")) throw new Error("packaged technical docs are unavailable");
  // Exercise the actual installed CLI and a fresh database; never production data.
  const one = JSON.parse(runCli("workspace", "create", "smoke-keep"));
  const two = JSON.parse(runCli("workspace", "create", "smoke-dispose"));
  if (one.id !== "smoke-keep" || two.id !== "smoke-dispose") throw new Error("packaged workspace creation failed");
  const a = JSON.parse(runCli("creds", "razorpay", one.id));
  const b = JSON.parse(runCli("creds", "razorpay", two.id));
  if (a.keyId === b.keyId) throw new Error("packaged workspace credential collision");
  for (const [creds, receipt] of [[a, "fixture-a"], [b, "fixture-b"]]) {
    const response = await fetch(`${base}/razorpay/v1/orders`, { method: "POST", headers: { authorization: "Basic " + Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString("base64"), "content-type": "application/json" }, body: JSON.stringify({ amount: 1000, currency: "INR", receipt }) });
    if (!response.ok || (await response.json()).receipt !== receipt) throw new Error("packaged consumer order failed");
  }
  const boot = runCli("bootstrap", one.id);
  const bootAgain = runCli("bootstrap", one.id);
  if (!boot.includes(a.keyId) || !bootAgain.includes(a.keyId)) throw new Error("bootstrap failed to retain credentials");
  runCli("workspace", "reset", two.id);
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise((_, reject) => setTimeout(() => reject(new Error("packaged server shutdown timeout")), 5000))]);
  await start();
  const recovered = JSON.parse(runCli("workspace", "get", one.id));
  if (recovered.id !== one.id || recovered.credentials.razorpay.keyId !== a.keyId || recovered.credentials.razorpay.keySecret) throw new Error("packaged survivor did not restore or exposed its secret");
  const removed = await fetch(`${base}/control/v1/workspaces/${two.id}`, {headers: {"x-atlas-token": cliEnv.ATLAS_CONTROL_TOKEN}});
  if (removed.status !== 404) throw new Error("disposed packaged workspace resurrected");
  console.log(`atlas-engine ${expectedVersion} package smoke passed on ${process.platform}`);
} finally {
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


