import { discardBody } from "@/lib/utils";

export type MeReply = { ok: boolean; status: number; body: any };

let pending: Promise<MeReply> | null = null;

/**
 * GET /api/me, shared. GlobalNav (useAccount) and the library store
 * (movie-store) both need it on every page load; they now share one request
 * instead of sending two. `fresh` asks again (window focus, a client-side
 * navigation): the answer can change after login/logout in another tab.
 * The body is always read, so the request ends (see discardBody). A network
 * failure is not kept: the next caller retries.
 */
export function fetchMe({ fresh = false }: { fresh?: boolean } = {}): Promise<MeReply> {
  if (!pending || fresh) {
    const request: Promise<MeReply> = fetch("/api/me", { credentials: "include", cache: "no-store" }).then(async (res) => {
      if (!res.ok) {
        await discardBody(res);
        return { ok: false, status: res.status, body: null };
      }
      return { ok: true, status: res.status, body: await res.json().catch(() => null) };
    });
    pending = request;
    request.catch(() => {
      if (pending === request) pending = null;
    });
  }
  return pending;
}

/** Tests only: forget the shared answer. */
export function resetMeForTests() {
  pending = null;
}
