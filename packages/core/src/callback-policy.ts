/** Atlas is a local simulator. Outbound callbacks must use approved test origins. */
export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.toLowerCase() === "localhost";
}

function origins(value: string | undefined): Set<string> {
  return new Set((value ?? "").split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
    const url = new URL(item);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("Expected exact HTTP(S) origins in Atlas configuration");
    }
    return url.origin;
  }));
}

export function isAllowedAtlasOrigin(raw: string, explicit: string | undefined): boolean {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    return isLoopbackHost(url.hostname) || origins(explicit).has(url.origin);
  } catch {
    return false;
  }
}

export function validateCallbackUrl(raw: string, env: NodeJS.ProcessEnv = process.env): URL {
  const url = new URL(raw);
  if (url.hash || !isAllowedAtlasOrigin(raw, env.ATLAS_CALLBACK_ORIGINS)) {
    throw new Error("Callback origin is not allowed; use loopback or explicitly configure a trusted test origin");
  }
  return url;
}

export async function fetchAtlasCallback(target: string, init: RequestInit, env: NodeJS.ProcessEnv = process.env): Promise<Response> {
  const url = validateCallbackUrl(target, env);
  const timeoutMs = Number(env.ATLAS_CALLBACK_TIMEOUT_MS ?? 5000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw new Error("ATLAS_CALLBACK_TIMEOUT_MS must be an integer between 1 and 60000");
  }
  return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
}
