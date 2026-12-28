// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { MovieCard } from "@/lib/types";

// hls.js is replaced by a recorder: the test asserts *whether* the light build
// is imported, and what the player asks of it.
const hls = vi.hoisted(() => {
  const instances: { loadSource: ReturnType<typeof vi.fn>; attachMedia: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; config: unknown }[] = [];
  const state = { imported: 0, supported: true, instances };
  return state;
});
vi.mock("hls.js/dist/hls.light.js", () => {
  hls.imported += 1;
  class Hls {
    static ErrorTypes = { MEDIA_ERROR: "mediaError", NETWORK_ERROR: "networkError" };
    static Events = { ERROR: "hlsError" };
    static isSupported = () => hls.supported;
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    on = vi.fn();
    off = vi.fn();
    startLoad = vi.fn();
    recoverMediaError = vi.fn();
    constructor(public config: unknown) {
      hls.instances.push(this);
    }
  }
  return { default: Hls };
});

const history = vi.hoisted(() => ({ addHistory: vi.fn() }));
vi.mock("@/components/LocalMovieActions", () => history);

import { MoviePlayer } from "./MoviePlayer";

const movie: MovieCard = { slug: "phim-a", name: "Phim A", poster: "", thumb: "", type: "series" };
const EMBED = "https://embed.test/e/1";
const HLS = "https://stream.test/v/index.m3u8";
const DESKTOP_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36";

function device(userAgent: string, nativeHls: boolean) {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue(userAgent.includes("iPhone") ? "iPhone" : "Linux x86_64");
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) =>
    nativeHls && type === "application/vnd.apple.mpegurl" ? "maybe" : ""
  );
}

const player = (props: Partial<Parameters<typeof MoviePlayer>[0]> = {}) =>
  render(
    <MoviePlayer
      initialOpen
      movie={movie}
      title="Phim A"
      episodeLabel="Tập 1"
      episodeKey="tap-1"
      episodeName="Tập 1"
      serverName="Vietsub #1"
      embedSrc={EMBED}
      hlsSrc={HLS}
      {...props}
    />
  );

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  hls.imported = 0;
  hls.supported = true;
  hls.instances.length = 0;
  history.addHistory.mockClear();
});

afterEach(() => {
  // Unmount while the media stubs are still installed (jsdom has no media stack).
  cleanup();
  vi.restoreAllMocks();
});

describe("MoviePlayer", () => {
  test("closed: renders no player, no iframe, no video", () => {
    device(DESKTOP_UA, false);
    const view = player({ initialOpen: false });
    expect(view.container.querySelector("iframe, video, #movie-player")).toBeNull();
    expect(history.addHistory).not.toHaveBeenCalled();
  });

  test.each([["desktop", DESKTOP_UA], ["android", ANDROID_UA]])("%s prefers the embed behind a Play facade; no iframe and no hls.js before Play", async (_name, ua) => {
    device(ua, false);
    const view = player();
    const play = await screen.findByRole("button", { name: "Phát Phim A" });
    expect(view.container.querySelector("iframe, video")).toBeNull();
    // Opening the player records a plain visit (no episode).
    expect(history.addHistory).toHaveBeenCalledWith(movie);

    fireEvent.click(play);
    expect(view.container.querySelector("iframe")!.getAttribute("src")).toBe(EMBED);
    // The explicit Play records the episode.
    expect(history.addHistory).toHaveBeenLastCalledWith(movie, { server: "Vietsub #1", key: "tap-1", name: "Tập 1" });
    expect(hls.imported).toBe(0);
  });

  test("iOS with native HLS plays the m3u8 in <video> and never imports hls.js", async () => {
    device(IPHONE_UA, true);
    const view = player();
    await waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());
    const video = view.container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(HLS);
    expect(video.hasAttribute("autoplay")).toBe(false);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(view.container.querySelector("iframe")).toBeNull();
    await act(async () => {});
    expect(hls.imported).toBe(0);

    // Pressing play on the native controls records the episode once per server+episode.
    fireEvent.play(video);
    fireEvent.play(video);
    expect(history.addHistory.mock.calls.filter((c) => c.length === 2)).toEqual([[movie, { server: "Vietsub #1", key: "tap-1", name: "Tập 1" }]]);
  });

  test("iOS without an m3u8 falls back to the embed facade", async () => {
    device(IPHONE_UA, true);
    player({ hlsSrc: undefined });
    expect(await screen.findByRole("button", { name: "Phát Phim A" })).toBeTruthy();
  });

  test("desktop with only an m3u8 uses the MSE path: hls.js light is imported and attached", async () => {
    device(DESKTOP_UA, false);
    const view = player({ embedSrc: undefined });
    await waitFor(() => expect(hls.instances).toHaveLength(1));
    expect(hls.imported).toBe(1);
    expect(hls.instances[0].loadSource).toHaveBeenCalledWith(HLS);
    expect(hls.instances[0].attachMedia).toHaveBeenCalledWith(view.container.querySelector("video"));
    expect(view.container.querySelector("iframe")).toBeNull();
  });

  test("preferredMode=hls on desktop picks the stream even when an embed exists", async () => {
    device(DESKTOP_UA, false);
    const view = player({ preferredMode: "hls" });
    await waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());
    expect(screen.queryByRole("button", { name: "Phát Phim A" })).toBeNull();
  });

  test("preferredMode=iframe on iOS still shows the facade first", async () => {
    device(IPHONE_UA, true);
    const view = player({ preferredMode: "iframe" });
    await screen.findByRole("button", { name: "Phát Phim A" });
    expect(view.container.querySelector("iframe, video")).toBeNull();
  });

  test("unsafe or missing sources say so", async () => {
    device(DESKTOP_UA, false);
    player({ embedSrc: "javascript:alert(1)", hlsSrc: "ftp://x/y.m3u8" });
    expect(await screen.findByText("Nguồn này không phát được. Hãy chọn nguồn hoặc tập khác.")).toBeTruthy();
  });

  test("native HLS failure falls back to the embed facade", async () => {
    device(IPHONE_UA, true);
    const view = player();
    await waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());
    fireEvent.error(view.container.querySelector("video")!);
    expect(await screen.findByRole("button", { name: "Phát Phim A" })).toBeTruthy();
    expect(view.container.querySelector("iframe")).toBeNull();
  });

  test("the close button unmounts the player", async () => {
    device(DESKTOP_UA, false);
    const view = player();
    await screen.findByRole("button", { name: "Phát Phim A" });
    fireEvent.click(screen.getByRole("button", { name: "Đóng player" }));
    expect(view.container.querySelector("#movie-player")).toBeNull();
  });

  test("a Play without an episode key does not record an episode", async () => {
    device(DESKTOP_UA, false);
    player({ episodeKey: "", episodeName: "" });
    fireEvent.click(await screen.findByRole("button", { name: "Phát Phim A" }));
    expect(history.addHistory.mock.calls.every((c) => c.length === 1)).toBe(true);
  });
});
