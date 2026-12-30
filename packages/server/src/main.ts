import { serve } from "@hono/node-server";
import { createStoreFromEnv } from "@atlas/core";
import { assertSafeAtlasBind, attachSqlitePersistence, createAtlasApp } from "./index.js";

const host = process.env.ATLAS_HOST ?? "127.0.0.1";
const port = Number(process.env.ATLAS_PORT ?? 4400);
assertSafeAtlasBind(host);

const { store, sqlite, mode } = createStoreFromEnv();
const app = createAtlasApp(store);

if (sqlite) {
  attachSqlitePersistence(app, store, sqlite);
  const shutdown = () => {
    store.stopRealtimeScheduler();
    try { sqlite.saveAll(store); }
    catch { console.error("[atlas-sqlite] failed to persist shutdown state"); }
    sqlite.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

console.log("══════════════════════════════════════════════════");
console.log("  ATLAS SIMULATION — NOT REAL MONEY / NOT REAL META");
console.log("══════════════════════════════════════════════════");
console.log(`  listening on http://${host}:${port}`);
console.log(`  store      ${mode}`);
console.log(`  health     GET  /health`);
console.log(`  control    /control/v1/*`);
console.log(`  razorpay   /razorpay/v1/*`);
console.log(`  whatsapp   /whatsapp/v22.0/*`);
console.log("══════════════════════════════════════════════════");

serve({ fetch: app.fetch, hostname: host, port });
