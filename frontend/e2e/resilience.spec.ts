// Failure paths and cache coherence: unknown movie -> not-found page; API down -> error page (never
// a 404); a title changed in the DB reaches both Next workers after one revalidate POST to the
// balancer. The API-down test restarts the API in `finally`, so later specs see a healthy stack.
import { test, expect, control, gotoSettled, REVALIDATE_SECRET, WORKER_PORTS } from "./fixtures";

test.describe.configure({ mode: "serial" });

test("an unknown movie or person renders the not-found page", async ({ page }) => {
  for (const path of ["/movie/seed-khong-ton-tai", "/person/seed-khong-ton-tai-1"]) {
    const response = await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Không tìm thấy trang.");
    await expect(page.getByText("Không tải được danh mục phim.")).toHaveCount(0);
    // HTTP status: the prerendered layout shell streams before notFound() runs (no loading.tsx since
    // `instant = false`, but the shell still commits the status), so the document is a 200
    // ("soft 404"); Next marks it noindex instead. Reported, not asserted as 404 (see report).
    expect([200, 404], path).toContain(response?.status());
    expect(await page.locator('meta[name="robots"][content*="noindex"]').count(), `${path} is noindex`).toBeGreaterThan(0);
  }
  // A hidden row is not found either; an alias resolves to its canonical movie.
  await page.goto("/movie/seed-le-hidden");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Không tìm thấy trang.");
  await gotoSettled(page, "/movie/seed-le-slug-cu");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Phim Có Slug Cũ");
});

test.describe("API down", () => {
  test.use({
    // Server-side fetch failures surface in the browser as the error boundary; the RSC retry logs them.
    allowConsole: /./
  });

  test("shows the error page, not a 404, and recovers when the API is back", async ({ page }) => {
    // seed-le-150 is visited by no other spec, so no worker has it in its render cache.
    await control("/api/stop");
    try {
      await page.goto("/movie/seed-le-150");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Không tải được danh mục phim.");
      await expect(page.getByText("Không tìm thấy trang.")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Thử lại" })).toBeVisible();
    } finally {
      await control("/api/start");
    }
    await expect(async () => {
      await page.goto("/movie/seed-le-150");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Phim Lẻ Thử Nghiệm 150", { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  });
});

test("a title without a source says so: no play button, and ?play=1 opens no player", async ({ page }) => {
  await gotoSettled(page, "/movie/seed-le-no-stream?play=1");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Phim Chưa Có Tập");
  await expect(page.getByText("Chưa có nguồn phim")).toBeVisible();
  await expect(page.getByRole("link", { name: "Phát", exact: true })).toHaveCount(0);
  await expect(page.locator("#player, #movie-player")).toHaveCount(0);
});

test.describe("a dead stream (real hls.js)", () => {
  test.use({ allowConsole: /stream\.seed\.test/ });
  const PLAYLIST = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg0.ts\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST\n";
  const cors = { "access-control-allow-origin": "*" };

  for (const [name, playlist] of [["playlist", null], ["segments", PLAYLIST]] as const) {
    test(`dead ${name}: the player says so instead of loading forever`, async ({ page }) => {
      await page.route("https://stream.seed.test/**", (route) =>
        playlist && route.request().url().endsWith(".m3u8")
          ? route.fulfill({ status: 200, headers: cors, contentType: "application/vnd.apple.mpegurl", body: playlist })
          : route.fulfill({ status: 404, headers: cors, body: "" }));
      // Source 1 (KKPhim) of this title has no embed, so the desktop player takes the HLS path.
      await page.goto("/movie/seed-le-two-sources?server=1&ep=full&play=1");
      await expect(page.locator("#movie-player video")).toBeVisible();
      await expect(page.locator("#movie-player")).toContainText("Nguồn này không phát được. Hãy chọn nguồn hoặc tập khác.", { timeout: 20_000 });
    });
  }
});

test("revalidation reaches both workers", async ({ request }) => {
  expect(WORKER_PORTS.length).toBe(2);
  const slug = "seed-le-040";
  const oldTitle = "Phim Lẻ Thử Nghiệm 040";
  const newTitle = "Phim Lẻ Đã Đổi Tên 040";
  const titleOn = async (port: number) => {
    const html = await (await request.get(`http://127.0.0.1:${port}/movie/${slug}`)).text();
    return html.includes(newTitle) ? "new" : html.includes(oldTitle) ? "old" : "missing";
  };

  // Warm the render cache of each worker (requests go straight to the worker ports).
  for (const port of WORKER_PORTS) expect(await titleOn(port)).toBe("old");
  // The DB and Valkey change; both workers keep serving their cached render.
  expect((await control("/movie/title", { slug, title: newTitle })).updated).toBe(1);
  for (const port of WORKER_PORTS) expect(await titleOn(port)).toBe("old");

  const unauthorized = await request.post("/api/internal/revalidate", { data: { tags: [`movie:${slug}`] } });
  expect(unauthorized.status()).toBe(401);
  const response = await request.post("/api/internal/revalidate", {
    headers: { "x-blueflare-revalidate": REVALIDATE_SECRET },
    data: { tags: [`movie:${slug}`] }
  });
  expect(response.status()).toBe(200);
  for (const port of WORKER_PORTS) await expect.poll(() => titleOn(port), { timeout: 10_000 }).toBe("new");
  // And through the balancer.
  const page = await (await request.get(`/movie/${slug}`)).text();
  expect(page).toContain(newTitle);
});
