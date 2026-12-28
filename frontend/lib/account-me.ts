import { discardBody } from "@/lib/utils";

export type MeReply = { ok: boolean; status: number; body: any };

/** "unknown": the API failed or could not be reached, which says nothing about the login. */
export type LoginState = "user" | "guest" | "unknown";

const RETRY_DELAYS_MS = [1_000, 3_000];

let pending: Promise<MeReply> | null = null;

export function loginState(me: MeReply): LoginState {
  if (me.status === 401) return "guest";
  if (!me.ok || !me.body) return "unknown";
  return me.body.user ? "user" : "guest";
}

// The body is always read, so the request ends (see discardBody). Status 0: no answer at all.
async function askMe(): Promise<MeReply> {
  try {
    const res = await fetch("/api/me", { credentials: "include", cache: "no-store" });
    if (res.ok) return { ok: true, status: res.status, body: await res.json().catch(() => null) };
    await discardBody(res);
    return { ok: false, status: res.status, body: null };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

async function askMeAgain(): Promise<MeReply> {
  let me = await askMe();
  for (const delay of RETRY_DELAYS_MS) {
    if (loginState(me) !== "unknown") break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    me = await askMe();
  }
  return me;
}

/**
 * GET /api/me, shared. GlobalNav (useAccount) and the library store
 * (movie-store) both need it on every page load; they now share one request
 * instead of sending two. `fresh` asks again (window focus, a client-side
 * navigation): the answer can change after login/logout in another tab.
 * `retry` is for a caller that has no login state yet: an unknown answer is
 * asked again after 1 s and 3 s. Never rejects; an unknown answer is not kept.
 */
export function fetchMe({ fresh = false, retry = false }: { fresh?: boolean; retry?: boolean } = {}): Promise<MeReply> {
  if (!pending || fresh) {
    const request = retry ? askMeAgain() : askMe();
    pending = request;
    void request.then((me) => {
      if (pending === request && loginState(me) === "unknown") pending = null;
    });
  }
  return pending;
}

/** Tests only: forget the shared answer. */
export function resetMeForTests() {
  pending = null;
}
