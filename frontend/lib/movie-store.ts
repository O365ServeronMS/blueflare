import type { MovieCard } from "@/lib/types";
import { CATALOG_BASE } from "@/lib/catalog";
import { fetchMe, loginState } from "@/lib/account-me";
import { discardBody } from "@/lib/utils";
import {
  buildImportPayload,
  chunk,
  missingSlugs,
  parseCardsResponse,
  parseServerItems,
  pushGuestHistory,
  pushToHead,
  removeSlug,
  resolveCards,
  runOptimistic,
  toEpisodeBody,
  releaseLock,
  shouldImport,
  tryAcquireLock,
  upsertCard,
  LIST_LIMIT,
  type EpisodeRef,
  type SlugEntry,
  type StoredMovie,
} from "@/lib/movie-sync";

/**
 * Browser-only favorites/history store with two backends behind one API.
 * Guests use localStorage exactly as before. Logged-in users use /api/me/*;
 * their server lists live only in memory (never in the guest keys), so logging
 * out cannot leak them. The server returns only slugs, so card data comes from
 * a local slug->card cache filled whenever a movie is saved or watched.
 */

export type ListKey = "favorites" | "history";
export type StoreMode = "loading" | "guest" | "user";

const KEYS: Record<ListKey, string> = {
  favorites: "blueflare:favorites",
  history: "blueflare:history",
};
const CARDS_KEY = "blueflare:cards";
const IMPORT_LOCK_KEY = "blueflare:import-lock";
// Slugs saved in this browser while the API could not say who is logged in. Only these are imported into an
// account whose first import is done: the rest of the guest lists may belong to someone else.
const UNSYNCED_KEY = "blueflare:unsynced";
const UPDATED_EVENT = "blueflare:local-movies-updated";

let mode: StoreMode = "loading";
let server: Record<ListKey, SlugEntry[]> = { favorites: [], history: [] };
let started: Promise<void> | null = null;
let importing = false;
let loginUnknown = false;
// Per list: writes still running, and a count that moves when one starts and when it ends.
const openWrites: Record<ListKey, number> = { favorites: 0, history: 0 };
const writeMoves: Record<ListKey, number> = { favorites: 0, history: 0 };
// The end of the last write of each list. The next one waits for it: the account proxy retries while the api restarts,
// so two sent together (save, then un-save) could land in either order.
const lastWrite: Record<ListKey, Promise<unknown>> = { favorites: Promise.resolve(), history: Promise.resolve() };
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || "null");
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function readGuestList(list: ListKey): StoredMovie[] {
  if (typeof window === "undefined") return [];
  return readJson<StoredMovie[]>(KEYS[list], []);
}

export function writeGuestList(list: ListKey, movies: StoredMovie[]) {
  try {
    localStorage.setItem(KEYS[list], JSON.stringify(movies.slice(0, LIST_LIMIT)));
  } catch {
    // Storage full or blocked: the stored list is unchanged and the UI keeps showing it.
    // Callers fire this as `void toggleFavorite(...)`, so throwing would only surface as an
    // unhandled rejection.
    return;
  }
  window.dispatchEvent(new Event(UPDATED_EVENT));
}

function readCards(): Record<string, MovieCard> {
  return readJson<Record<string, MovieCard>>(CARDS_KEY, {});
}

function rememberCards(cards: readonly MovieCard[]) {
  if (!cards.length) return;
  try {
    let cache = readCards();
    for (const card of cards) if (card?.slug) cache = upsertCard(cache, card);
    localStorage.setItem(CARDS_KEY, JSON.stringify(cache));
  } catch {
    // storage full or blocked: cards just will not resolve later
  }
}

// A phone that changes networks can leave a request open for minutes, and the next write of the list waits for it.
// Longer than the account proxy (10 s) and a restart of the frontend, which Caddy waits out, need together.
const ANSWER_LIMIT_MS = 30_000;

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  const controller = new AbortController(); // AbortSignal.timeout is missing in browsers we still serve
  const timer = setTimeout(() => controller.abort(), ANSWER_LIMIT_MS);
  try {
    return await fetch(path, {
      method,
      credentials: "include",
      cache: "no-store",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

const resolving = new Set<string>();

/**
 * Fill the card cache for server slugs with no local card via the public
 * /api/cards endpoint (<=60 per call). Anonymous request: no cookies. Failures
 * leave slugs hidden; the next refresh retries because nothing is recorded.
 */
async function resolveMissingCards(): Promise<void> {
  const wanted = missingSlugs([...server.favorites, ...server.history], readCards(), resolving);
  if (!wanted.length) return;
  wanted.forEach((slug) => resolving.add(slug));
  await Promise.all(
    chunk(wanted).map(async (batch) => {
      try {
        const res = await fetch(`${CATALOG_BASE}/api/cards?slugs=${batch.map(encodeURIComponent).join(",")}`, {
          credentials: "omit",
          headers: { Accept: "application/json" },
        });
        if (!res.ok) return discardBody(res);
        const cards = parseCardsResponse(await res.json().catch(() => null));
        if (cards.length) {
          rememberCards(cards);
          emit();
        }
      } catch {
        // network failure: slugs stay hidden until the next refresh
      } finally {
        batch.forEach((slug) => resolving.delete(slug));
      }
    })
  );
}

function storeOrRemove(key: string, value: unknown) {
  if (value) localStorage.setItem(key, JSON.stringify(value));
  else localStorage.removeItem(key);
}

type Unsynced = Partial<Record<ListKey, string[]>>;

function noteUnsynced(list: ListKey, slug: string) {
  if (!loginUnknown && !importing) return;
  const unsynced = readJson<Unsynced>(UNSYNCED_KEY, {});
  try {
    localStorage.setItem(UNSYNCED_KEY, JSON.stringify({ ...unsynced, [list]: [...new Set([slug, ...(unsynced[list] ?? [])])].slice(0, LIST_LIMIT) }));
  } catch {
    // storage full or blocked: the entry stays in the guest list only
  }
}

function toGuest(unknown = false) {
  mode = "guest";
  loginUnknown = unknown;
  server = { favorites: [], history: [] };
  emit();
}

/**
 * Sends the guest lists to the account; with `only`, just those entries. What was sent leaves the browser; what
 * was saved while the request ran stays, noted for the next import.
 */
async function runImport(only?: Unsynced): Promise<void> {
  importing = true;
  const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    if (!tryAcquireLock(localStorage, IMPORT_LOCK_KEY, owner, Date.now())) return;
    const toSend = (list: ListKey) => readGuestList(list).filter((movie) => !only || only[list]?.includes(movie.slug));
    const sent = { favorites: toSend("favorites"), history: toSend("history") };
    if (!only || sent.favorites.length || sent.history.length) {
      rememberCards([...sent.favorites, ...sent.history]);
      const res = await api("POST", "/api/me/import", buildImportPayload(sent.favorites, sent.history));
      if (!res.ok) {
        await discardBody(res);
        return; // keep guest data; retried on the next refresh
      }
    }
    const noted = readJson<Unsynced>(UNSYNCED_KEY, {});
    const later: Unsynced = {};
    for (const list of ["favorites", "history"] as const) {
      const kept = readGuestList(list).filter((movie) => !sent[list].some((item) => item.slug === movie.slug && item.savedAt === movie.savedAt));
      const slugs = (noted[list] ?? []).filter((slug) => kept.some((movie) => movie.slug === slug));
      if (slugs.length) later[list] = slugs;
      storeOrRemove(KEYS[list], kept.length ? kept : null);
    }
    storeOrRemove(UNSYNCED_KEY, later.favorites || later.history ? later : null);
    window.dispatchEvent(new Event(UPDATED_EVENT));
  } catch {
    // network failure: guest data stays untouched
  } finally {
    releaseLock(localStorage, IMPORT_LOCK_KEY, owner);
    importing = false;
  }
}

/**
 * null when the API fails: the list already shown stays, and so does the login. The same for an answer that
 * overlapped a write: it may predate the write and would undo it on screen.
 */
async function fetchList(list: ListKey): Promise<SlugEntry[] | null> {
  const moves = writeMoves[list];
  try {
    const res = await api("GET", `/api/me/${list}`);
    if (!res.ok) return discardBody(res).then(() => null);
    const items = parseServerItems(await res.json().catch(() => null));
    return openWrites[list] || writeMoves[list] !== moves ? null : items;
  } catch {
    return null;
  }
}

// `fresh` is false only for the first load, which shares GlobalNav's request.
async function refresh(fresh = true): Promise<void> {
  const me = await fetchMe({ fresh, retry: mode === "loading" });
  const login = loginState(me);
  if (login === "unknown") {
    if (mode === "loading") toGuest(true);
    return;
  }
  if (login === "guest") return toGuest();
  const unsynced = readJson<Unsynced | null>(UNSYNCED_KEY, null);
  if (shouldImport(me.body.imported, importing)) await runImport();
  else if (unsynced && !importing) await runImport(unsynced);
  const [favorites, history] = await Promise.all([fetchList("favorites"), fetchList("history")]);
  server = { favorites: favorites ?? server.favorites, history: history ?? server.history };
  mode = "user";
  loginUnknown = false;
  emit();
  void resolveMissingCards();
}

function start(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (!started) {
    started = refresh(false);
    window.addEventListener("focus", () => void refresh());
  }
  return started;
}

export function refreshAccountStore() {
  return refresh();
}

export function subscribeMovieStore(onChange: () => void) {
  void start();
  listeners.add(onChange);
  window.addEventListener("storage", onChange);
  window.addEventListener("focus", onChange);
  window.addEventListener(UPDATED_EVENT, onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
    window.removeEventListener("focus", onChange);
    window.removeEventListener(UPDATED_EVENT, onChange);
  };
}

export const SERVER_SNAPSHOT = "loading|[]";

/** Stable string snapshot `<mode>|<json items>` for useSyncExternalStore. */
export function getSnapshot(list: ListKey): string {
  const items = mode === "user" ? resolveCards(server[list], readCards()) : readGuestList(list);
  return `${mode}|${JSON.stringify(items)}`;
}

/** Whether the list holds `slug`. Unlike the snapshot it also knows account entries whose card is not in this browser. */
export function isInList(list: ListKey, slug: string): boolean {
  return (mode === "user" ? server[list] : readGuestList(list)).some((entry) => entry.slug === slug);
}

export function parseSnapshot(snapshot: string): { mode: StoreMode; items: StoredMovie[] } {
  const cut = snapshot.indexOf("|");
  return { mode: snapshot.slice(0, cut) as StoreMode, items: JSON.parse(snapshot.slice(cut + 1)) };
}

async function optimisticServerWrite(list: ListKey, next: SlugEntry[], request: () => Promise<boolean>) {
  const previous = server[list];
  openWrites[list] += 1;
  writeMoves[list] += 1;
  try {
    return await runOptimistic({
      previous,
      next,
      apply: (value) => {
        server = { ...server, [list]: value };
        emit();
      },
      request: () => {
        const answer = lastWrite[list].then(request);
        lastWrite[list] = answer.catch(() => {});
        return answer;
      },
      isCurrent: () => server[list] === next,
    });
  } finally {
    openWrites[list] -= 1;
    writeMoves[list] += 1;
  }
}

/**
 * Save or remove one favorite. `save` is the opposite of what the button showed at the click, read before any wait:
 * a click made while the account list still loads must not turn into the other action.
 */
export async function toggleFavorite(movie: MovieCard, save = !isInList("favorites", movie.slug)): Promise<void> {
  if (typeof window === "undefined") return;
  await start();
  if (!save) return removeFromList("favorites", movie.slug);
  if (mode === "user") {
    rememberCards([movie]);
    if (isInList("favorites", movie.slug)) return;
    await optimisticServerWrite(
      "favorites",
      pushToHead(server.favorites, movie.slug, Date.now(), 500),
      async () => (await api("PUT", `/api/me/favorites/${encodeURIComponent(movie.slug)}`)).ok
    );
    return;
  }
  if (isInList("favorites", movie.slug)) return;
  noteUnsynced("favorites", movie.slug);
  writeGuestList("favorites", [{ ...movie, savedAt: Date.now() }, ...readGuestList("favorites")]);
}

/**
 * Record `movie` in history. Pass `ep` only on an explicit Play: it stores the
 * last watched episode. A plain visit (no `ep`) keeps whatever episode is stored.
 */
export async function recordHistory(movie: MovieCard, ep?: EpisodeRef): Promise<void> {
  if (typeof window === "undefined") return;
  await start();
  if (mode === "user") {
    rememberCards([movie]);
    await optimisticServerWrite(
      "history",
      pushToHead(server.history, movie.slug, Date.now(), LIST_LIMIT, ep),
      async () => (await api("PUT", `/api/me/history/${encodeURIComponent(movie.slug)}`, ep ? toEpisodeBody(ep) : undefined)).ok
    );
    return;
  }
  noteUnsynced("history", movie.slug);
  writeGuestList("history", pushGuestHistory(readGuestList("history"), movie, Date.now(), ep));
}

/** Delete the whole history: localStorage for guests, one DELETE for an account. */
export async function clearHistory(): Promise<void> {
  await start();
  if (mode !== "user") return writeGuestList("history", []);
  await optimisticServerWrite("history", [], async () => (await api("DELETE", "/api/me/history")).ok);
}

/**
 * Remove one movie from a list: one DELETE for an account. Never takes a next list from the page: the page shows only
 * entries with a cached card, so the ones it does not show (a hidden title) would be deleted as well.
 */
export async function removeFromList(list: ListKey, slug: string): Promise<void> {
  await start();
  if (mode !== "user") return writeGuestList(list, readGuestList(list).filter((item) => item.slug !== slug));
  await optimisticServerWrite(
    list,
    removeSlug(server[list], slug),
    async () => (await api("DELETE", `/api/me/${list}/${encodeURIComponent(slug)}`)).ok
  );
}
