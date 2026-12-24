// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// What each page hands its client component; the components have their own tests.
const seen = vi.hoisted(() => ({ AuthForm: vi.fn(), StoredMovieGrid: vi.fn(), AdminDashboard: vi.fn() }));
vi.mock("@/components/AuthForm", () => ({ AuthForm: (props: object) => { seen.AuthForm(props); return null; } }));
vi.mock("@/components/StoredMovieGrid", () => ({ StoredMovieGrid: (props: object) => { seen.StoredMovieGrid(props); return null; } }));
vi.mock("@/components/AdminDashboard", () => ({ AdminDashboard: (props: object) => { seen.AdminDashboard(props); return null; } }));

const login = await import("./login/page");
const signup = await import("./signup/page");
const admin = await import("./admin/page");
const favorites = await import("./favorites/page");
const history = await import("./history/page");

beforeEach(() => Object.values(seen).forEach((spy) => spy.mockClear()));
afterEach(() => vi.unstubAllEnvs());

describe.each([
  ["login", login, "/signup", "Đăng ký"],
  ["signup", signup, "/login", "Đăng nhập"]
] as const)("%s page", (mode, page, otherPath, otherLabel) => {
  const show = async (returnTo?: string | string[]) => render(await page.default({ searchParams: Promise.resolve({ returnTo }) }));
  const other = () => new URL(screen.getByRole("link", { name: otherLabel }).getAttribute("href")!, "http://x");

  test("hands the form and the link to the other page the same way back", async () => {
    await show("/list/phim-bo?page=2");
    expect(seen.AuthForm.mock.lastCall![0]).toMatchObject({ mode, returnTo: "/list/phim-bo?page=2" });
    expect([other().pathname, other().searchParams.get("returnTo")]).toEqual([otherPath, "/list/phim-bo?page=2"]);
  });

  test.each(["https://evil.example/", "//evil.example/x", "/\\evil.example", "javascript:alert(1)"])("drops the unsafe returnTo %s from both", async (returnTo) => {
    await show(returnTo);
    expect(seen.AuthForm.mock.lastCall![0].returnTo).toBe("");
    expect([other().pathname, other().search]).toEqual([otherPath, ""]);
  });

  test("takes the first of a repeated returnTo", async () => {
    await show(["/favorites", "/history"]);
    expect(seen.AuthForm.mock.lastCall![0].returnTo).toBe("/favorites");
  });

  test("stays out of search engines", () => {
    expect(page.metadata.robots).toEqual({ index: false, follow: false });
  });
});

describe("Turnstile site key", () => {
  const siteKey = async () => {
    render(await signup.default({ searchParams: Promise.resolve({}) }));
    return seen.AuthForm.mock.lastCall![0].turnstileSiteKey;
  };

  test("is read per request, so a container restart is enough to change it", async () => {
    vi.stubEnv("TURNSTILE_SITE_KEY", "key-1");
    expect(await siteKey()).toBe("key-1");
    vi.stubEnv("TURNSTILE_SITE_KEY", "");
    expect(await siteKey()).toBe("");
  });
});

describe("library and admin pages", () => {
  test("favorites and history show their own list", () => {
    render(<favorites.default />);
    expect(seen.StoredMovieGrid.mock.lastCall![0]).toEqual({ type: "favorites" });
    render(<history.default />);
    expect(seen.StoredMovieGrid.mock.lastCall![0]).toEqual({ type: "history" });
  });

  test("the admin page is not indexed and leaves access to the dashboard's API calls", () => {
    render(<admin.default />);
    expect(admin.metadata.robots).toEqual({ index: false, follow: false });
    expect(seen.AdminDashboard).toHaveBeenCalledTimes(1);
  });
});
