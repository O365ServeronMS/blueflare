import { afterEach } from "vitest";

// Hermetic guard: a test that forgets to stub `fetch` must fail loudly instead
// of reaching img.bluesia.net or any other real host. Loopback stays allowed
// for tests that run their own local HTTP servers.
const realFetch = globalThis.fetch;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function targetUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

globalThis.fetch = function guardedFetch(input: RequestInfo | URL, init?: RequestInit) {
  const raw = targetUrl(input);
  let host = "";
  try {
    host = new URL(raw, "http://localhost").hostname;
  } catch {
    // relative or odd URL: resolved against localhost above
  }
  if (!LOOPBACK.has(host) && !LOOPBACK.has(`[${host}]`)) {
    return Promise.reject(new Error(`unexpected network request in a test: ${raw}`));
  }
  return realFetch(input, init);
} as typeof fetch;

if (typeof document !== "undefined") {
  const { cleanup } = await import("@testing-library/react");
  afterEach(() => {
    cleanup();
  });
}
