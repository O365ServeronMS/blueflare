// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { expect, test, vi } from "vitest";

const useLastEpisode = vi.hoisted(() => vi.fn());
vi.mock("@/components/LocalMovieActions", () => ({ useLastEpisode }));
const { LastWatchedBadge } = await import("./LastWatchedBadge");

test.each([
  ["the last watched episode", { key: "tap-2", server: "Vietsub" }, "Đang xem"],
  ["an entry stored before servers were kept", { key: "tap-2" }, "Đang xem"],
  ["the same episode on another server", { key: "tap-2", server: "Lồng tiếng" }, ""],
  ["another episode", { key: "tap-3", server: "Vietsub" }, ""],
  ["a film without history", undefined, ""]
])("%s", (_name, stored, text) => {
  useLastEpisode.mockReturnValue(stored);
  const { container } = render(<LastWatchedBadge slug="phim" serverName="Vietsub" episodeKey="tap-2" />);
  expect(container.textContent).toBe(text);
  expect(useLastEpisode).toHaveBeenLastCalledWith("phim");
});
