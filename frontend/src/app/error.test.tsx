// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const nav = vi.hoisted(() => ({ pathname: "/movie/a", refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ refresh: nav.refresh }),
}));

import ErrorPage from "./error";

const error = Object.assign(new Error("catalog down"), { digest: "x" });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-13T00:00:00Z") });
  sessionStorage.clear();
  nav.pathname = "/movie/a";
  nav.refresh.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("error.tsx", () => {
  test("renders the catalog error page with a retry and a link to saved movies", () => {
    render(<ErrorPage error={error} reset={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Không tải được danh mục phim.");
    expect(screen.getByRole("link", { name: "Phim đã lưu" }).getAttribute("href")).toBe("/favorites");
  });

  test("retries once by itself after 1.5 s", () => {
    const reset = vi.fn();
    render(<ErrorPage error={error} reset={reset} />);
    act(() => vi.advanceTimersByTime(1_499));
    expect(reset).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem("bf-err-retry:/movie/a")).toBe(String(Date.parse("2026-12-13T00:00:00Z")));
  });

  test("does not auto-retry the same path again within 30 s", () => {
    const first = render(<ErrorPage error={error} reset={vi.fn()} />);
    act(() => vi.advanceTimersByTime(2_000));
    first.unmount();

    const reset = vi.fn();
    act(() => vi.advanceTimersByTime(20_000));
    render(<ErrorPage error={error} reset={reset} />);
    act(() => vi.advanceTimersByTime(5_000));
    expect(reset).not.toHaveBeenCalled();
  });

  test("auto-retries again once the 30 s window has passed, and per path", () => {
    sessionStorage.setItem("bf-err-retry:/movie/a", String(Date.now() - 30_001));
    sessionStorage.setItem("bf-err-retry:/movie/b", String(Date.now() - 1_000));
    const resetA = vi.fn();
    const a = render(<ErrorPage error={error} reset={resetA} />);
    act(() => vi.advanceTimersByTime(1_500));
    expect(resetA).toHaveBeenCalledTimes(1);
    a.unmount();

    nav.pathname = "/movie/b";
    const resetB = vi.fn();
    render(<ErrorPage error={error} reset={resetB} />);
    act(() => vi.advanceTimersByTime(5_000));
    expect(resetB).not.toHaveBeenCalled();
  });

  test("unmounting before the delay cancels the automatic retry", () => {
    const reset = vi.fn();
    const view = render(<ErrorPage error={error} reset={reset} />);
    view.unmount();
    act(() => vi.advanceTimersByTime(5_000));
    expect(reset).not.toHaveBeenCalled();
  });

  test("blocked sessionStorage disables the auto-retry; the button still works", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const reset = vi.fn();
    render(<ErrorPage error={error} reset={reset} />);
    act(() => vi.advanceTimersByTime(5_000));
    expect(reset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});
