// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

type Listener = (event: string, data?: { fatal?: boolean; type?: string; details?: string }) => void;
const hls = vi.hoisted(() => ({
  supported: true,
  instances: [] as { listeners: Map<string, Listener>; startLoad: ReturnType<typeof vi.fn>; recoverMediaError: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; off: ReturnType<typeof vi.fn>; config: Record<string, unknown> }[],
}));
vi.mock("hls.js/dist/hls.light.js", () => {
  class Hls {
    static ErrorTypes = { MEDIA_ERROR: "mediaError", NETWORK_ERROR: "networkError" };
    static Events = { ERROR: "hlsError", FRAG_BUFFERED: "hlsFragBuffered" };
    static isSupported = () => hls.supported;
    listeners = new Map<string, Listener>();
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    off = vi.fn();
    startLoad = vi.fn();
    recoverMediaError = vi.fn();
    on = (event: string, listener: Listener) => this.listeners.set(event, listener);
    constructor(public config: Record<string, unknown>) {
      hls.instances.push(this);
    }
  }
  return { default: Hls };
});

import { HlsVideo } from "./HlsVideo";

const SRC = "https://stream.test/v/index.m3u8";

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  hls.supported = true;
  hls.instances.length = 0;
});

afterEach(() => {
  // Unmount while the media stubs are still installed (jsdom has no media stack).
  cleanup();
  vi.restoreAllMocks();
});

async function mse(onPlaybackFailure = vi.fn()) {
  const view = render(<HlsVideo mode="hls-js" src={SRC} onPlaybackFailure={onPlaybackFailure} />);
  await waitFor(() => expect(hls.instances).toHaveLength(1));
  const instance = hls.instances[0];
  const emit = (data: { fatal?: boolean; type?: string; details?: string }) => act(() => instance.listeners.get("hlsError")!("hlsError", data));
  const buffered = () => act(() => instance.listeners.get("hlsFragBuffered")!("hlsFragBuffered"));
  return { view, instance, emit, buffered, onPlaybackFailure };
}

describe("HlsVideo (hls.js path)", () => {
  test("network and media errors are recovered in place; non-fatal errors are ignored", async () => {
    const { instance, emit, buffered, onPlaybackFailure } = await mse();
    buffered();
    emit({ fatal: false, type: "networkError" });
    expect(instance.startLoad).not.toHaveBeenCalled();
    emit({ fatal: true, type: "networkError" });
    expect(instance.startLoad).toHaveBeenCalledTimes(1);
    emit({ fatal: true, type: "mediaError" });
    expect(instance.recoverMediaError).toHaveBeenCalledTimes(1);
    expect(onPlaybackFailure).not.toHaveBeenCalled();
  });

  test.each(["manifestLoadError", "manifestLoadTimeOut", "manifestParsingError", "levelLoadError"])("a dead playlist (%s) fails at once: hls.js has already retried it", async (details) => {
    const { instance, emit, onPlaybackFailure } = await mse();
    emit({ fatal: true, type: "networkError", details });
    expect(instance.startLoad).not.toHaveBeenCalled();
    expect(instance.destroy).toHaveBeenCalledTimes(1);
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
  });

  test("a source whose segments never loaded fails at the first fatal error", async () => {
    const { instance, emit, onPlaybackFailure } = await mse();
    emit({ fatal: true, type: "networkError", details: "fragLoadError" });
    expect(instance.startLoad).not.toHaveBeenCalled();
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
  });

  test("segments that stop loading fail after two reloads; a buffered segment starts the count again", async () => {
    const { instance, emit, buffered, onPlaybackFailure } = await mse();
    const dead = { fatal: true, type: "networkError", details: "fragLoadError" };
    buffered();
    emit(dead);
    emit(dead);
    buffered();
    emit(dead);
    emit(dead);
    expect(instance.startLoad).toHaveBeenCalledTimes(4);
    expect(onPlaybackFailure).not.toHaveBeenCalled();
    emit(dead);
    expect(instance.startLoad).toHaveBeenCalledTimes(4);
    expect(instance.destroy).toHaveBeenCalledTimes(1);
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
  });

  test("a network drop does not stop a video that still has buffer to play", async () => {
    const { view, instance, emit, onPlaybackFailure } = await mse();
    const dead = { fatal: true, type: "networkError", details: "fragLoadError" };
    const video = view.container.querySelector("video")!;
    const readyState = vi.spyOn(video, "readyState", "get").mockReturnValue(HTMLMediaElement.HAVE_ENOUGH_DATA);
    for (let i = 0; i < 6; i += 1) emit(dead);
    expect(instance.startLoad).toHaveBeenCalledTimes(6);
    expect(onPlaybackFailure).not.toHaveBeenCalled();
    readyState.mockReturnValue(HTMLMediaElement.HAVE_CURRENT_DATA);
    emit(dead);
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
  });

  test("media errors: two recoveries within a minute, then a failure; later ones count afresh", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { instance, emit, onPlaybackFailure } = await mse();
    const broken = { fatal: true, type: "mediaError", details: "bufferAppendError" };
    emit(broken);
    emit(broken);
    now.mockReturnValue(1_000_000 + 61_000);
    emit(broken);
    emit(broken);
    expect(instance.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(onPlaybackFailure).not.toHaveBeenCalled();
    emit(broken);
    expect(instance.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
  });

  test("an unrecoverable error destroys hls.js and reports the failure", async () => {
    const { instance, emit, onPlaybackFailure } = await mse();
    emit({ fatal: true, type: "otherError" });
    expect(instance.destroy).toHaveBeenCalledTimes(1);
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Không thể phục hồi phiên phát HLS.")).toBeTruthy();
  });

  test("unmount detaches listeners and destroys the instance", async () => {
    const { view, instance } = await mse();
    view.unmount();
    expect(instance.off).toHaveBeenCalledWith("hlsError", expect.any(Function));
    expect(instance.off).toHaveBeenCalledWith("hlsFragBuffered", expect.any(Function));
    expect(instance.destroy).toHaveBeenCalled();
  });

  test("no MSE support reports a failure without building a player", async () => {
    hls.supported = false;
    const onPlaybackFailure = vi.fn();
    render(<HlsVideo mode="hls-js" src={SRC} onPlaybackFailure={onPlaybackFailure} />);
    expect(await screen.findByText("Trình duyệt không hỗ trợ HLS.")).toBeTruthy();
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
    expect(hls.instances).toHaveLength(0);
  });

  test("buffer config is larger on a good connection, default on save-data", async () => {
    Object.defineProperty(navigator, "connection", { configurable: true, value: { effectiveType: "4g", saveData: false } });
    const first = await mse();
    expect(first.instance.config.maxBufferLength).toBe(180);
    first.view.unmount();
    hls.instances.length = 0;
    Object.defineProperty(navigator, "connection", { configurable: true, value: { effectiveType: "4g", saveData: true } });
    const second = await mse();
    expect(second.instance.config.maxBufferLength).toBe(60);
    Reflect.deleteProperty(navigator, "connection");
  });
});

describe("HlsVideo (native path)", () => {
  test("sets the source on <video> without autoplay and reports a media error", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
    const onPlaybackFailure = vi.fn();
    const view = render(<HlsVideo mode="native-hls" src={SRC} onPlaybackFailure={onPlaybackFailure} poster="https://img.test/p.webp" />);
    const video = view.container.querySelector("video")!;
    await waitFor(() => expect(video.getAttribute("src")).toBe(SRC));
    expect(video.autoplay).toBe(false);
    expect(video.getAttribute("poster")).toBe("https://img.test/p.webp");
    expect(hls.instances).toHaveLength(0);
    fireEvent.error(video);
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Không thể phát nguồn HLS gốc.")).toBeTruthy();
  });

  test("a browser without native HLS fails fast", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("");
    const onPlaybackFailure = vi.fn();
    render(<HlsVideo mode="native-hls" src={SRC} onPlaybackFailure={onPlaybackFailure} />);
    expect(await screen.findByText("Trình duyệt không hỗ trợ HLS gốc.")).toBeTruthy();
    expect(onPlaybackFailure).toHaveBeenCalledTimes(1);
  });
});
