// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { NowPlayingMetadata } from "./NowPlayingMetadata";

const session = { metadata: null as null | Record<string, unknown> };
function supportMediaSession() {
  Object.defineProperty(navigator, "mediaSession", { value: session, configurable: true });
  vi.stubGlobal("MediaMetadata", class { constructor(init: object) { Object.assign(this, init); } });
}

afterEach(() => {
  Reflect.deleteProperty(navigator, "mediaSession");
  session.metadata = null;
  vi.unstubAllGlobals();
});

describe("NowPlayingMetadata", () => {
  test("follows the episode and clears the lock screen when the player goes away", () => {
    supportMediaSession();
    const view = render(<NowPlayingMetadata name="Phim A" type="series" episodeName="Tập 1" />);
    expect(session.metadata).toMatchObject({ title: "Phim A", artist: "Tập 1" });
    view.rerender(<NowPlayingMetadata name="Phim A" type="series" episodeName="Tập 2" />);
    expect(session.metadata).toMatchObject({ artist: "Tập 2" });
    view.unmount();
    expect(session.metadata).toBeNull();
  });

  test("a browser without the MediaSession API is left alone", () => {
    expect("mediaSession" in navigator).toBe(false);
    expect(() => render(<NowPlayingMetadata name="Phim A" />).unmount()).not.toThrow();
  });
});
