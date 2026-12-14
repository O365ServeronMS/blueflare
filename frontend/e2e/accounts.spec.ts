// Accounts through the UI: signup, the session cookie, guest data imported into the account,
// favorites synced, logout, login, and /admin for a normal user vs the seeded admin.
// Budget: one UI signup per run (the API allows 5 per IP per hour; every run has its own IP).
import { test, expect, gotoSettled, runIp, ADMIN_EMAIL, ADMIN_PASSWORD, RUN_ID } from "./fixtures";

const USER_EMAIL = `e2e-user-${RUN_ID}-${Date.now()}@seed.test`;
const USER_PASSWORD = "e2e-user-password-0001";

test.describe.configure({ mode: "serial" });
test.use({
  extraHTTPHeaders: { "X-Forwarded-For": runIp(11) },
  // The browser logs the expected refusals: a wrong password (401) and a normal user's admin call (404).
  allowConsole: /status of 401 .*\/api\/auth\/login\)$|status of 404 .*\/api\/me\/admin\/users\?page=1\)$/
});

async function serverSlugs(page: import("@playwright/test").Page, list: "favorites" | "history") {
  const response = await page.request.get(`/api/me/${list}`);
  expect(response.status()).toBe(200);
  const body = await response.json();
  const items = Array.isArray(body) ? body : body.items || [];
  return items.map((item: { slug: string }) => item.slug);
}

test("signup imports guest favorites, sets bf_session, syncs, logs out and back in", async ({ page, context }) => {
  // As a guest, save a favorite locally.
  await gotoSettled(page, "/movie/seed-le-004");
  await page.getByRole("button", { name: "Thêm vào danh sách của tôi" }).click();
  await expect(page.getByRole("button", { name: "Bỏ khỏi danh sách của tôi" })).toBeVisible();

  // Sign up through the form.
  await gotoSettled(page, "/signup?returnTo=%2Ffavorites");
  await page.getByLabel("Email").fill(USER_EMAIL);
  await page.getByLabel("Mật khẩu").fill(USER_PASSWORD);
  await page.getByRole("button", { name: "Tạo tài khoản" }).click();
  await expect(page).toHaveURL(/\/favorites$/);

  // The proxy really set the session cookie on localhost (Secure in production mode).
  const cookie = (await context.cookies()).find((item) => item.name === "bf_session");
  expect(cookie, "bf_session cookie").toBeTruthy();
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe("Lax");
  expect(cookie?.secure).toBe(true);
  expect(await page.evaluate(() => document.cookie)).not.toContain("bf_session");

  // Guest favorites were imported into the account and the guest keys cleared.
  await expect.poll(() => serverSlugs(page, "favorites")).toContain("seed-le-004");
  await expect(page.getByText("Phim Lẻ Thử Nghiệm 004")).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("blueflare:favorites"))).toBeNull();

  // A favorite added while signed in goes to the account.
  await gotoSettled(page, "/movie/seed-le-005");
  await page.getByRole("button", { name: "Thêm vào danh sách của tôi" }).click();
  await expect(page.getByRole("button", { name: "Bỏ khỏi danh sách của tôi" })).toBeVisible();
  await expect.poll(() => serverSlugs(page, "favorites")).toEqual(expect.arrayContaining(["seed-le-004", "seed-le-005"]));
  expect(await page.evaluate(() => localStorage.getItem("blueflare:favorites"))).toBeNull();

  // Logout from the account menu clears the cookie and the signed-in lists.
  await page.getByRole("button", { name: "Tài khoản" }).click();
  await page.getByRole("menuitem", { name: "Đăng xuất" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(async () => (await context.cookies()).some((item) => item.name === "bf_session")).toBe(false);
  await gotoSettled(page, "/favorites");
  await expect(page.getByText("Phim Lẻ Thử Nghiệm 005")).toHaveCount(0);

  // A wrong password is refused with a message, the right one signs back in.
  await gotoSettled(page, "/login?returnTo=%2Ffavorites");
  await page.getByLabel("Email").fill(USER_EMAIL);
  await page.getByLabel("Mật khẩu").fill("wrong-password-000");
  await page.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(page.getByRole("main").getByRole("alert")).not.toBeEmpty();
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("Mật khẩu").fill(USER_PASSWORD);
  await page.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(page).toHaveURL(/\/favorites$/);
  await expect(page.getByText("Phim Lẻ Thử Nghiệm 005")).toBeVisible();
  await expect(page.getByText("Phim Lẻ Thử Nghiệm 004")).toBeVisible();

  // A normal user gets the 404 from the admin API and the no-access message.
  const adminCall = page.waitForResponse((response) => response.url().includes("/api/me/admin/users"));
  await page.goto("/admin");
  expect((await adminCall).status()).toBe(404);
  await expect(page.getByText("Bạn không có quyền truy cập trang này.")).toBeVisible();
});

test("the seeded admin sees the dashboard", async ({ page }) => {
  await gotoSettled(page, "/login?returnTo=%2Fadmin");
  await page.getByLabel("Email").fill(ADMIN_EMAIL);
  await page.getByLabel("Mật khẩu").fill(ADMIN_PASSWORD);
  const adminCall = page.waitForResponse((response) => response.url().includes("/api/me/admin/users"));
  await page.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  expect((await adminCall).status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Admin Dashboard");
  await expect(page.getByText("Phiên đang hoạt động")).toBeVisible();
  await expect(page.getByText(ADMIN_EMAIL).first()).toBeVisible();
  // The admin entry is in the account menu.
  await page.getByRole("button", { name: "Tài khoản" }).click();
  await expect(page.getByRole("menuitem", { name: "Admin Dashboard" })).toBeVisible();
});
