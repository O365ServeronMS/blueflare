// Smoke: the stack answers and the main pages render seeded data.
import { test, expect } from "./fixtures";

test("home, a list and a movie render seeded data", async ({ page, request }) => {
  const health = await request.get("/healthz");
  expect(health.status()).toBe(200);

  const home = await page.goto("/");
  expect(home?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Phim đang được xem nhiều" })).toBeVisible();

  const list = await page.goto("/list/phim-le");
  expect(list?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Phim lẻ" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Phim Lẻ Thử Nghiệm 001" })).toBeVisible();

  const movie = await page.goto("/movie/seed-le-002");
  expect(movie?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Phim Lẻ Thử Nghiệm 002" })).toBeVisible();
});
