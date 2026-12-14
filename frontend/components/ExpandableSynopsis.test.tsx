// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { ExpandableSynopsis } from "./ExpandableSynopsis";

describe("ExpandableSynopsis", () => {
  test("renders nothing for empty or tag-only text", () => {
    expect(render(<ExpandableSynopsis text="" />).container.innerHTML).toBe("");
    expect(render(<ExpandableSynopsis text="<p> </p>" />).container.innerHTML).toBe("");
    expect(render(<ExpandableSynopsis />).container.innerHTML).toBe("");
  });

  test("strips HTML and renders the copy as text", () => {
    const view = render(<ExpandableSynopsis text="<p>Một <b>câu chuyện</b></p><script>x()</script>" />);
    expect(view.container.querySelector("b, script")).toBeNull();
    expect(view.container.querySelector(".movie-synopsis-copy")!.textContent).toContain("Một câu chuyện");
  });

  test("toggles between 'Xem thêm' and 'Thu gọn' and reports the state", () => {
    const onExpandedChange = vi.fn();
    const view = render(<ExpandableSynopsis text="Nội dung" lines={3} onExpandedChange={onExpandedChange} />);
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.style.getPropertyValue("--bf-synopsis-lines")).toBe("3");
    const button = screen.getByRole("button", { name: "Xem thêm" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(root.className).toContain("is-expanded");
    expect(screen.getByRole("button", { name: "Thu gọn" }).getAttribute("aria-expanded")).toBe("true");
    expect(onExpandedChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Thu gọn" }));
    expect(onExpandedChange).toHaveBeenLastCalledWith(false);
  });

  test("a new resetKey collapses it again (hero rotation)", () => {
    const view = render(<ExpandableSynopsis text="Nội dung" resetKey="a" />);
    fireEvent.click(screen.getByRole("button", { name: "Xem thêm" }));
    view.rerender(<ExpandableSynopsis text="Nội dung khác" resetKey="b" />);
    expect(screen.getByRole("button", { name: "Xem thêm" })).toBeTruthy();
  });
});
