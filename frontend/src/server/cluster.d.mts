import type http from "node:http";

export interface Upstream {
  host: string;
  port: number;
  up: boolean;
  inflight: number;
  /** performance.now() of the last response it sent to a visitor. */
  answeredAt: number;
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
export interface BalancerOptions {
  precompressed?: Map<string, PrecompressedEntry>;
  headerTimeoutMs?: number;
  revalidateTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface Balancer extends http.Server {
  drain(): Promise<void>;
}

export function createBalancer(upstreams: Upstream[], options?: BalancerOptions): Balancer;
export function probeWorker(upstream: Upstream, timeoutMs?: number): Promise<boolean>;

export interface RunningWorker {
  index: number;
  upstream: Upstream;
  child: { kill: (signal: "SIGKILL") => unknown };
}

export function createWatchdog(
  running: () => RunningWorker[],
  options?: {
    probe?: (upstream: Upstream) => Promise<boolean>;
    maxFailures?: number;
    total?: number;
    onSilent?: () => void;
    log?: (message: string) => void;
  }
): () => Promise<void>;

export interface WaitOptions {
  intervalMs?: number;
  maxIntervalMs?: number;
  attemptTimeoutMs?: number;
  warnAfterMs?: number;
  log?: (message: string) => void;
}

export function waitUntilListening(upstream: Upstream, shouldStop: () => boolean, options?: WaitOptions): Promise<boolean>;
