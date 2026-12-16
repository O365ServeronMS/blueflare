// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const nav = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.pathname }));
vi.mock("@/lib/catalog", () => ({ searchMovies: vi.fn(async () => ({ title: "", items: [], page: 1 })) }));

import { GlobalNav } from "./GlobalNav";
import { resetMeForTests } from "@/lib/account-me";

type MeReply = { status: number; body?: unknown } | "network";

function stubMe(reply: MeReply) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/me") {
      if (reply === "network") throw new TypeError("offline");
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
    }
    if (url === "/api/auth/logout") return new Response("{}", { status: 200 });
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function at(pathname: string, search = "") {
  nav.pathname = pathname;
  window.history.replaceState(null, "", `${pathname}${search}`);
}

function primaryLinks() {
  const bar = screen.getByRole("navigation", { name: "Điều hướng chính" });
  return within(bar).getAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/list/") || a.textContent === "Trang chủ");
}

const current = () => primaryLinks().filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent);

beforeEach(() => {
  resetMeForTests();
  at("/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GlobalNav active tab", () => {
  test.each([
    ["/", "Trang chủ"],
    ["/list/phim-le", "Phim lẻ"],
    ["/list/phim-bo", "Phim bộ"],
    ["/list/tv-shows", "TV Shows"],
    ["/list/hoat-hinh", "Hoạt hình"],
  ])("%s lights up %s only", async (path, label) => {
    stubMe({ status: 401 });
    at(path, "?page=3");
    render(<GlobalNav />);
    expect(current()).toEqual([label]);
    await waitFor(() => expect(screen.getByRole("link", { name: "Đăng nhập" })).toBeTruthy());
  });

  test("a movie page follows its returnTo after hydration and lights nothing without one", async () => {
    stubMe({ status: 401 });
    at("/movie/abc", `?returnTo=${encodeURIComponent("/list/tv-shows?page=2")}`);
    render(<GlobalNav />);
    await waitFor(() => expect(current()).toEqual(["TV Shows"]));

    at("/movie/abc");
    const view = render(<GlobalNav />);
    await act(async () => {});
    expect(within(view.container).queryAllByRole("link").filter((a) => a.getAttribute("aria-current") === "page")).toEqual([]);
  });

  test("search pages light no category tab", () => {
    stubMe({ status: 401 });
    at("/search", "?q=abc");
    render(<GlobalNav />);
    expect(current()).toEqual([]);
  });
});

describe("GlobalNav account state", () => {
  test("a guest sees a login link that returns to the current page with its query", async () => {
    stubMe({ status: 401 });
    at("/list/phim-bo", "?page=4&country=han-quoc");
    render(<GlobalNav />);
    const login = await screen.findByRole("link", { name: "Đăng nhập" });
    expect(login.getAttribute("href")).toBe(`/login?returnTo=${encodeURIComponent("/list/phim-bo?page=4&country=han-quoc")}`);
  });

  test("a guest's 401 body is read, so the request finishes (Lighthouse waits on it)", async () => {
    const fetchMock = stubMe({ status: 401, body: { error: "unauthorized" } });
    render(<GlobalNav />);
    await waitFor(() => expect(screen.getByRole("link", { name: "Đăng nhập" })).toBeTruthy());
    const reply = (await fetchMock.mock.results[0].value) as Response;
    expect(reply.bodyUsed).toBe(true);
  });

  test("the login link is the loading default and stays on network failure", async () => {
    const fetchMock = stubMe("network");
    render(<GlobalNav />);
    expect(screen.getByRole("link", { name: "Đăng nhập" })).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.getByRole("link", { name: "Đăng nhập" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Tài khoản" })).toBeNull();
  });

  test("on the auth pages the login link carries no returnTo", async () => {
    stubMe({ status: 401 });
    at("/login", "?returnTo=%2Flist%2Fphim-le");
    render(<GlobalNav />);
    expect((await screen.findByRole("link", { name: "Đăng nhập" })).getAttribute("href")).toBe("/login");
  });

  test("a signed-in user gets the account menu; admin only for admins", async () => {
    stubMe({ status: 200, body: { user: { id: 1 }, admin: false } });
    const view = render(<GlobalNav />);
    fireEvent.click(await screen.findByRole("button", { name: "Tài khoản" }));
    const menu = screen.getByRole("menu", { name: "Tài khoản" });
    expect(within(menu).queryByRole("menuitem", { name: /Admin/ })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: /Đăng xuất/ })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    view.unmount();

    resetMeForTests(); // a new page load: the shared /api/me answer starts empty
    stubMe({ status: 200, body: { user: { id: 1 }, admin: true } });
    render(<GlobalNav />);
    fireEvent.click(await screen.findByRole("button", { name: "Tài khoản" }));
    expect(screen.getByRole("menuitem", { name: /Admin Dashboard/ }).getAttribute("href")).toBe("/admin");
  });

  test("logout posts to the same-origin proxy and reloads home", async () => {
    const fetchMock = stubMe({ status: 200, body: { user: { id: 1 } } });
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, pathname: "/", search: "", assign });
    render(<GlobalNav />);
    fireEvent.click(await screen.findByRole("button", { name: "Tài khoản" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Đăng xuất/ }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/logout", expect.objectContaining({ method: "POST", credentials: "include" }));
  });
});

describe("GlobalNav panels and features", () => {
  test("the search toggle mounts the suggest box only when opened", async () => {
    stubMe({ status: 401 });
    render(<GlobalNav />);
    expect(screen.queryByPlaceholderText("Tên phim, diễn viên hoặc thể loại")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Mở tìm kiếm" }));
    expect(screen.getByPlaceholderText("Tên phim, diễn viên hoặc thể loại")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByPlaceholderText("Tên phim, diễn viên hoặc thể loại")).toBeNull();
  });

  test("featureSearch=false removes the search button", () => {
    stubMe({ status: 401 });
    render(<GlobalNav featureSearch={false} />);
    expect(screen.queryByRole("button", { name: "Mở tìm kiếm" })).toBeNull();
  });

  test("featureLocalLibrary=false hides favorites and history", () => {
    stubMe({ status: 401 });
    const view = render(<GlobalNav featureLocalLibrary={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Mở menu" }));
    expect(view.container.querySelector('a[href="/favorites"]')).toBeNull();
    expect(view.container.querySelector('a[href="/history"]')).toBeNull();
  });

  test("the mobile menu lists every tab and marks the active one", () => {
    stubMe({ status: 401 });
    at("/list/hoat-hinh");
    const view = render(<GlobalNav />);
    fireEvent.click(screen.getByRole("button", { name: "Mở menu" }));
    const active = view.container.querySelectorAll('a[aria-current="page"]');
    expect([...active].map((a) => a.textContent)).toEqual(["Hoạt hình", "Hoạt hình"]);
    expect(screen.getByRole("button", { name: "Đóng menu" })).toBeTruthy();
  });
});
