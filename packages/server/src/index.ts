import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AtlasStore, type SqliteWorkspaceStore, isAllowedAtlasOrigin, isLoopbackHost } from "@atlas/core";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { createControlApp } from "./control.js";
import { createProviderRegistry } from "./providers.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.ATLAS_BUILD_LAYOUT === "package"
  ? moduleDir
  : path.resolve(moduleDir, "../../..");
const atlasVersion = process.env.ATLAS_BUILD_VERSION ?? "0.1.0";
const siteDir = path.join(repoRoot, "site");
const docsDir = path.join(repoRoot, "docs");

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

async function serveFile(root: string, reqPath: string): Promise<Response | null> {
  const cleaned = reqPath.replace(/^\/+/, "") || "index.html";
  const full = path.normalize(path.join(root, cleaned));
  if (!full.startsWith(root)) return null;
  try {
    const data = await readFile(full);
    const ext = path.extname(full).toLowerCase();
    return new Response(data, {
      headers: {
        "content-type": mime[ext] ?? "application/octet-stream",
        "cache-control": "no-cache",
      },
    });
  } catch {
    return null;
  }
}

/** The token may be omitted for loopback-only development; never on external binds. */
export function assertSafeAtlasBind(host: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!isLoopbackHost(host) && env.ATLAS_EXPERIMENTAL_SES === "1") {
    throw new Error("Experimental SES requires a loopback ATLAS_HOST");
  }
  if (!isLoopbackHost(host) && !env.ATLAS_CONTROL_TOKEN?.trim()) {
    throw new Error("ATLAS_CONTROL_TOKEN is required when ATLAS_HOST is not loopback");
  }
}

export function createAtlasApp(
  store = new AtlasStore(),
  registry = createProviderRegistry(),
): Hono {
  const app = new Hono();
  registry.attachToStore(store);

  // Browser clients on trusted local test origins can load checkout.js and
  // reach the simulator. Browser access from other origins is blocked.
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin && !isAllowedAtlasOrigin(origin, process.env.ATLAS_CORS_ORIGINS)) {
      return c.json({ error: "Origin is not allowed" }, 403);
    }
    await next();
  });
  app.use("*", cors({ origin: (origin) =>
    isAllowedAtlasOrigin(origin, process.env.ATLAS_CORS_ORIGINS) ? origin : null,
  }));

  app.get("/health", (c) =>
    c.json({
      ok: true,
      service: "atlas",
      version: atlasVersion,
      banner: "ATLAS SIMULATION — NOT REAL MONEY / NOT REAL META",
      workspaces: store.listWorkspaces().length,
      providers: registry.list().map((m) => m.id),
    }),
  );

  app.route("/control/v1", createControlApp(store, registry));

  const mounted = new Set<string>();
  for (const mod of registry.list()) {
    for (const mountPath of mod.mountPaths) {
      if (mounted.has(mountPath)) continue;
      mounted.add(mountPath);
      app.route(mountPath, mod.createApp(store));
    }
  }

  app.get("/docs/*", async (c) => {
    const sub = c.req.path.replace(/^\/docs\/?/, "");
    const res = await serveFile(docsDir, sub);
    return res ?? c.json({ error: "Not found", path: c.req.path }, 404);
  });

  app.get("/", async (c) => {
    const res = await serveFile(siteDir, "index.html");
    return res ?? c.json({ error: "Landing page missing" }, 500);
  });

  app.get("/styles.css", async (c) => {
    const res = await serveFile(siteDir, "styles.css");
    return res ?? c.json({ error: "Not found" }, 404);
  });

  app.get("/main.js", async (c) => {
    const res = await serveFile(siteDir, "main.js");
    return res ?? c.json({ error: "Not found" }, 404);
  });

  app.notFound((c) => c.json({ error: "Not found", path: c.req.path }, 404));

  return app;
}

/** SQLite fixture state must be durable before the HTTP response acknowledges it. */
export function attachSqlitePersistence(app: Hono, store: AtlasStore, sqlite: SqliteWorkspaceStore): void {
  const originalFetch = app.fetch.bind(app);
  app.fetch = (async (request, ...rest) => {
    const response = await originalFetch(request, ...rest);
    try {
      sqlite.saveAll(store);
      return response;
    } catch {
      // A failed SQLite operation must not acknowledge the in-memory state as durable.
      // Do not include filesystem paths, fixture contents, credentials or internal errors.
      console.error("[atlas-sqlite] failed to persist HTTP state");
      return new Response(JSON.stringify({ error: "Unable to persist Atlas workspace state" }), {
        status: 503, headers: { "content-type": "application/json" },
      });
    }
  }) as typeof app.fetch;
}

export { AtlasStore };
