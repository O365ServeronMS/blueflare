import type http from "node:http";

export interface Upstream {
  host: string;
  port: number;
  up: boolean;
  inflight: number;
  agent: http.Agent;
}

export function makeUpstream(port: number, host?: string): Upstream;
export function pickEncoding(acceptEncoding?: string): "br" | "gzip" | null;
export function pickUpstream(upstreams: Upstream[], start?: number): Upstream | null;
export interface PrecompressedEntry {
  file: string;
  type: string;
  size: number;
  etag: string;
}

export function indexPrecompressed(staticDir: string): Map<string, PrecompressedEntry>;
export function createBalancer(upstreams: Upstream[], options?: { precompressed?: Map<string, PrecompressedEntry> }): http.Server;

export interface WaitOptions {
  intervalMs?: number;
  maxIntervalMs?: number;
  attemptTimeoutMs?: number;
  warnAfterMs?: number;
  log?: (message: string) => void;
}

export function waitUntilListening(upstream: Upstream, shouldStop: () => boolean, options?: WaitOptions): Promise<boolean>;
