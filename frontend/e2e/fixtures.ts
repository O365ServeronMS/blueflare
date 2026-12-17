// Shared Playwright fixture for every spec.
//
// Network policy (hermetic, spec §2.2):
//   - loopback (localhost, 127.0.0.1, [::1]) passes through: the frontend balancer and the API;
//   - https://img.bluesia.net/* (hard-coded in lib/catalog.ts) is re-routed to the local API;
//   - every other request is aborted and recorded. Hosts in EXPECTED_EXTERNAL_HOSTS are the
//     synthetic stream hosts of the seed (an embed iframe after Play, an HLS probe) and are
//     allowed; any other host fails the test.
// Page errors (uncaught exceptions) and console errors fail the test too, apart from the
// browser's own "Failed to load resource" lines for requests a test expects to fail (guest
// GET /api/me 401, the aborted seed stream hosts). A test can allow more with `allowConsole`
// (patterns match "<text> (<source url>)").
import { test as base, expect, type Page, type Request } from "@playwright/test";

export const API_URL = process.env.E2E_API_URL || "http://127.0.0.1:3200";
export const CONTROL_URL = process.env.E2E_CONTROL_URL || "";
export const WORKER_PORTS = (process.env.E2E_WORKER_PORTS || "").split(",").filter(Boolean).map(Number);
export const REVALIDATE_SECRET = process.env.E2E_REVALIDATE_SECRET || "e2e";
export const RUN_ID = Number(process.env.E2E_RUN_ID || "1");
export const ADMIN_EMAIL = "admin@seed.test";
export const ADMIN_PASSWORD = "e2e-admin-password-0001";

/** Synthetic hosts from backend/testkit/seed.js streams(); requests to them are aborted, not errors. */
export const EXPECTED_EXTERNAL_HOSTS = new Set(["embed.seed.test", "stream.seed.test"]);
const CATALOG_HOST = "img.bluesia.net";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** A unique X-Forwarded-For per run (and per suffix), so the API's rate limits never collide across runs. */
export function runIp(suffix: number) {
  return `10.${(RUN_ID >> 8) & 255}.${RUN_ID & 255}.${suffix}`;
}

export type NetworkLedger = { aborted: string[]; unexpected: string[]; rerouted: number };

type Fixtures = {
  ledger: NetworkLedger;
  /** Extra console errors a test expects; matched against "<text> (<source url>)". */
  allowConsole: RegExp | null;
  consoleErrors: string[];
  guards: void;
};

export const test = base.extend<Fixtures>({
  allowConsole: [null, { option: true }],
  ledger: async ({ context }, use) => {
    const ledger: NetworkLedger = { aborted: [], unexpected: [], rerouted: 0 };
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === "data:" || url.protocol === "blob:") return route.continue();
      if (LOOPBACK.has(url.hostname)) return route.continue();
      if (url.hostname === CATALOG_HOST) {
        ledger.rerouted += 1;
        const target = API_URL + url.pathname + url.search;
        try {
          const response = await route.fetch({ url: target });
          return route.fulfill({ response });
        } catch {
          return route.abort("connectionrefused");
        }
      }
      ledger.aborted.push(url.hostname);
      if (!EXPECTED_EXTERNAL_HOSTS.has(url.hostname)) ledger.unexpected.push(url.href);
      return route.abort("blockedbyclient");
    });
    await use(ledger);
    if (ledger.aborted.length) console.log(`[network] aborted external hosts: ${[...new Set(ledger.aborted)].join(", ")}`);
    expect(ledger.unexpected, "requests to unexpected external hosts").toEqual([]);
  },
  consoleErrors: async ({ page, allowConsole }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push("pageerror: " + error.message));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      const where = message.location()?.url || "";
      if (expectedResourceFailure(text, where)) return;
      const line = `${text}${where ? ` (${where})` : ""}`;
      if (allowConsole?.test(line)) return;
      errors.push(`console.error: ${line}`);
    });
    await use(errors);
    expect(errors, "page errors / console errors").toEqual([]);
  },
  // Every test gets the guards, whether or not it names them.
  guards: [async ({ ledger, consoleErrors }, use) => {
    void ledger;
    void consoleErrors;
    await use();
  }, { auto: true }]
});

function expectedResourceFailure(text: string, where: string) {
  if (!/^Failed to load resource/.test(text)) return false;
  let url: URL;
  try {
    url = new URL(where);
  } catch {
    return false;
  }
  if (EXPECTED_EXTERNAL_HOSTS.has(url.hostname)) return true;
  // useAccount: a guest's GET /api/me is a 401 by design.
  if (url.pathname === "/api/me" && /status of 401/.test(text)) return true;
  return false;
}

export { expect };

/** Control API of backend/testkit/e2e-stack.js. */
export async function control(path: string, body?: unknown) {
  if (!CONTROL_URL) throw new Error("E2E_CONTROL_URL is not set (run through scripts/e2e.sh)");
  const response = await fetch(CONTROL_URL + path, {
    method: body === undefined && path === "/state" ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`control ${path} -> ${response.status}: ${JSON.stringify(json)}`);
  return json;
}

/** Wait until no streamed skeleton (aria-busy) is left in <main>. No route has a loading.tsx since
 * the pages set `instant = false`; kept as a guard for in-page Suspense fallbacks. */
export async function streamed(page: Page) {
  await expect(page.locator('main [aria-busy="true"]')).toHaveCount(0, { timeout: 15_000 });
}

/** Wait until every <img> currently in the viewport has finished loading (or failed to a placeholder). */
export async function imagesSettled(page: Page) {
  await page.waitForFunction(() => {
    const images = Array.from(document.images).filter((img) => {
      const rect = img.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight &&
        rect.right > 0 && rect.left < window.innerWidth;
    });
    return images.every((img) => img.complete);
  }, undefined, { timeout: 15_000 });
}

/**
 * Navigate, wait for `load` and for the images in the viewport. ("networkidle" never settles:
 * the Next client keeps a request open, so it is not used.)
 */
export async function gotoSettled(page: Page, url: string) {
  const response = await page.goto(url, { waitUntil: "load" });
  await streamed(page);
  await imagesSettled(page);
  return response;
}

/** Fail fast on requests that should never happen from a page (e.g. a premature iframe). */
export function requestsTo(page: Page, predicate: (request: Request) => boolean) {
  const seen: string[] = [];
  page.on("request", (request) => { if (predicate(request)) seen.push(request.url()); });
  return seen;
}
