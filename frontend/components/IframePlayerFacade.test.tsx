// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { IframePlayerFacade } from "./IframePlayerFacade";

describe("IframePlayerFacade", () => {
  test("mounts no iframe before an explicit Play, then exactly one sandboxed iframe", () => {
    const onPlay = vi.fn();
    const view = render(<IframePlayerFacade src="https://embed.test/e/1" poster="https://img.test/i/d/1.webp" title="Phim A" onPlay={onPlay} />);
    expect(view.container.querySelector("iframe")).toBeNull();
    expect(view.container.querySelector("img")!.getAttribute("src")).toBe("https://img.test/i/d/1.webp");

    fireEvent.click(screen.getByRole("button", { name: "Phát Phim A" }));
    expect(onPlay).toHaveBeenCalledTimes(1);
    const frames = view.container.querySelectorAll("iframe");
    expect(frames).toHaveLength(1);
    expect(frames[0].getAttribute("src")).toBe("https://embed.test/e/1");
    expect(frames[0].getAttribute("title")).toBe("Phim A");
    expect(frames[0].getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-presentation allow-forms");
    expect(screen.queryByRole("button")).toBeNull();
  });

  test("without a poster no image is rendered", () => {
    const view = render(<IframePlayerFacade src="https://embed.test/e/1" title="Phim A" />);
    expect(view.container.querySelector("img")).toBeNull();
  });
});
