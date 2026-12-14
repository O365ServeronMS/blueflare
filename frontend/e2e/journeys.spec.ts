// Anonymous journeys over the seeded catalog (backend/testkit/seed.js). Desktop project only.
import { test, expect, gotoSettled, requestsTo } from "./fixtures";

const LE = (n: number) => `Phim Lẻ Thử Nghiệm ${String(n).padStart(3, "0")}`;
const PHIM_LE_PAGES = 12; // 274 ready phim-le rows / 24 per page

/** The visible pagination as text, e.g. "1 2 3 … 12" (the ellipsis is an aria-hidden span). */
async function paginationText(page: import("@playwright/test").Page) {
  return page.locator('nav[aria-label="Phân trang"] > div > *').evaluateAll((nodes) =>
    nodes.map((node) => (node.getAttribute("aria-hidden") === "true" ? "…" : (node.textContent || "").trim())).join(" ")
  );
}

test.describe("home", () => {
  test("hero, rails and links", async ({ page }) => {
    await gotoSettled(page, "/");
    // Hero: first SEED_HERO_SLUGS entry.
    const hero = page.getByRole("region", { name: "Nội dung nổi bật" });
    // The hero shows the original title; it rotates every 7 s, so read it before anything waits.
    await expect(hero.getByRole("heading", { level: 1 })).toHaveText("Seed Single 010", { timeout: 3_000 });
    await expect(hero.getByRole("link", { name: "Thông tin khác" })).toHaveAttribute("href", /^\/movie\/seed-le-010\?/);
    // Only the first visible hero image is eager / high priority.
    expect(await page.locator('img[fetchpriority="high"]').count()).toBe(1);
    expect(await page.locator('img[loading="eager"]').count()).toBe(1);
    await expect(hero.locator('img[loading="eager"]')).toHaveCount(1);
    // No embed iframe anywhere on the home page.
    await expect(page.locator("iframe")).toHaveCount(0);

    // Trending rail links to the full list and carries returnTo=/ into the movie page.
    const trending = page.getByRole("link", { name: "Phim đang được xem nhiều" });
    await expect(trending).toHaveAttribute("href", "/list/phim-moi-cap-nhat");
    const rails = page.locator("section[aria-labelledby^='rail-']");
    expect(await rails.count()).toBeGreaterThan(1);
    const firstCard = rails.first().locator("a.bf-media-card").first();
    const href = await firstCard.getAttribute("href");
    expect(href).toMatch(/^\/movie\/seed-[a-z0-9-]+\?returnTo=%2F/);
    await firstCard.click();
    await expect(page).toHaveURL(/\/movie\/seed-/);
    await expect(page.getByRole("navigation", { name: "Điều hướng chính" }).getByRole("link", { name: "Trang chủ", exact: true })).toHaveAttribute("aria-current", "page");
  });
});

test.describe("list", () => {
  test("default order, pagination window and page links", async ({ page }) => {
    await gotoSettled(page, "/list/phim-le");
    const grid = page.getByRole("region", { name: "Phim lẻ" });
    await expect(grid.getByRole("heading", { level: 2 })).toHaveText(Array.from({ length: 24 }, (_, index) => LE(index + 1)));
    expect(await paginationText(page)).toBe(`1 2 3 … ${PHIM_LE_PAGES}`);
    await expect(page.getByRole("link", { name: "Mới cập nhật", exact: true }).last()).toHaveAttribute("aria-current", "true");

    // PAGINATION.md examples, scaled to 12 pages.
    const windows: Array<[number, string]> = [
      [5, "1 2 3 4 5 6 7 … 12"],
      [6, "1 … 4 5 6 7 8 … 12"],
      [11, "1 … 9 10 11 12"],
      [12, "1 … 10 11 12"]
    ];
    for (const [current, expected] of windows) {
      await gotoSettled(page, `/list/phim-le?page=${current}`);
      expect(await paginationText(page), `window on page ${current}`).toBe(expected);
      await expect(page.locator('nav[aria-label="Phân trang"] [aria-current="page"]')).toHaveText(String(current));
    }
    // Page 2's first card is row 25.
    await gotoSettled(page, "/list/phim-le?page=2");
    await expect(page.getByRole("region", { name: "Phim lẻ" }).getByRole("heading", { level: 2 }).first()).toHaveText(LE(25));
    // Beyond the last page is clamped to the last page.
    await gotoSettled(page, "/list/phim-le?page=99");
    await expect(page.locator('nav[aria-label="Phân trang"] [aria-current="page"]')).toHaveText(String(PHIM_LE_PAGES));
  });

  test("Điểm cao chips sort by rating and page links keep sort", async ({ page }) => {
    await gotoSettled(page, "/list/phim-le");
    await page.getByRole("navigation", { name: "Sắp xếp" }).getByRole("link", { name: "Điểm cao" }).click();
    await expect(page).toHaveURL(/\/list\/phim-le\?sort=rating$/);
    const chips = page.getByRole("navigation", { name: "Sắp xếp" });
    await expect(chips.getByRole("link", { name: "Điểm cao" })).toHaveAttribute("aria-current", "true");
    await expect(chips.getByRole("link", { name: "Mới cập nhật" })).not.toHaveAttribute("aria-current", /.*/);
    // The header is the title and the two chips, nothing else.
    await expect(page.getByText("Xếp theo điểm IMDb")).toHaveCount(0);
    const grid = page.getByRole("region", { name: "Phim lẻ, xếp theo điểm" });
    // The sort key leads every card's meta row: "<score> IMDb|TMDB".
    const metas = await grid.locator(".bf-card-meta").evaluateAll((rows) => rows.map((row) => row.firstElementChild?.textContent || ""));
    expect(metas.length).toBe(24);
    for (const meta of metas) expect(meta).toMatch(/^\d\.\d(IMDb|TMDB)$/);
    // Unscored rows never come first.
    const first = await grid.getByRole("heading", { level: 2 }).first().textContent();
    expect(first).not.toBe("Chưa Có Điểm");
    // Page links keep sort; the "Mới cập nhật" chip drops it.
    await expect(page.getByRole("link", { name: "Trang 2" })).toHaveAttribute("href", "/list/phim-le?sort=rating&page=2");
    await expect(chips.getByRole("link", { name: "Mới cập nhật" })).toHaveAttribute("href", "/list/phim-le");
    // A card carries the sort in returnTo.
    await expect(grid.locator("a.bf-media-card").first()).toHaveAttribute("href", /returnTo=%2Flist%2Fphim-le%3Fsort%3Drating/);
    // country/category are not list parameters: the default list, no filter chip, chips link plain.
    await gotoSettled(page, "/list/phim-le?country=han-quoc&category=hanh-dong");
    await expect(page.getByRole("region", { name: "Phim lẻ" }).getByRole("heading", { level: 2 }).first()).toHaveText(LE(1));
    await expect(page.getByText("Xóa bộ lọc")).toHaveCount(0);
    await expect(chips.getByRole("link", { name: "Mới cập nhật" })).toHaveAttribute("aria-current", "true");
    await expect(chips.getByRole("link", { name: "Mới cập nhật" })).toHaveAttribute("href", "/list/phim-le");
    await expect(page.getByRole("link", { name: "Trang 2" })).toHaveAttribute("href", "/list/phim-le?page=2");
    // Non-sortable types ignore sort=rating and show no chips.
    await gotoSettled(page, "/list/hoat-hinh?sort=rating");
    await expect(page.getByRole("navigation", { name: "Sắp xếp" })).toHaveCount(0);
  });

  test("returnTo into the movie page and back", async ({ page }) => {
    await gotoSettled(page, "/list/phim-le?page=2");
    const card = page.getByRole("region", { name: "Phim lẻ" }).locator("a.bf-media-card").first();
    await expect(card).toHaveAttribute("href", "/movie/seed-le-025?returnTo=%2Flist%2Fphim-le%3Fpage%3D2");
    await card.click();
    await expect(page).toHaveURL("/movie/seed-le-025?returnTo=%2Flist%2Fphim-le%3Fpage%3D2");
    expect(new URL(page.url()).hash).toBe("");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(LE(25));
    // The category context lights the Phim lẻ tab.
    await expect(page.getByRole("navigation", { name: "Điều hướng chính" }).getByRole("link", { name: "Phim lẻ" })).toHaveAttribute("aria-current", "page");
    // Episode links keep returnTo.
    await expect(page.getByRole("region", { name: "Chọn nguồn Phát" }).getByRole("link").first()).toHaveAttribute("href", /returnTo=%2Flist%2Fphim-le%3Fpage%3D2/);
    await page.goBack();
    await expect(page).toHaveURL("/list/phim-le?page=2");
    await expect(page.locator('nav[aria-label="Phân trang"] [aria-current="page"]')).toHaveText("2");
  });

  test("/list/constructor and /list/__proto__ render the generic list page", async ({ page }) => {
    // An unknown type is the generic "Danh sách phim" page over the whole catalog (API: unknown
    // type = no type filter), exactly like any other unknown slug; it was a 5xx error page before the fix.
    await gotoSettled(page, "/list/khong-biet");
    const reference = await page.getByRole("region", { name: "Danh sách phim" }).getByRole("heading", { level: 2 }).allTextContents();
    expect(reference.length).toBe(24);
    for (const type of ["constructor", "__proto__"]) {
      const response = await page.goto(`/list/${type}`);
      expect(response?.status(), type).toBe(200);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Danh sách phim");
      await expect(page.getByRole("region", { name: "Danh sách phim" }).getByRole("heading", { level: 2 })).toHaveText(reference);
      await expect(page.getByText("Không tải được danh mục phim.")).toHaveCount(0);
      await expect(page.getByRole("navigation", { name: "Sắp xếp" })).toHaveCount(0);
    }
  });
});

test.describe("movie", () => {
  test("metadata, episodes, Play facade and the embed iframe", async ({ page }) => {
    const embeds = requestsTo(page, (request) => new URL(request.url()).hostname === "embed.seed.test");
    await gotoSettled(page, "/movie/seed-le-001");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(LE(1));
    await expect(page.getByText("Seed Single 001", { exact: true })).toBeVisible();
    for (const fact of ["2025", "FHD", "110 phút"]) await expect(page.locator(".bf-detail-content").getByText(fact, { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Chọn nguồn Phát" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Chọn nguồn Phát" }).getByRole("link", { name: "Full" })).toBeVisible();

    // Nothing mounts before an explicit Play.
    await expect(page.locator("iframe")).toHaveCount(0);
    await page.getByRole("link", { name: "Phát", exact: true }).click();
    await expect(page).toHaveURL(/play=1/);
    const facade = page.getByRole("button", { name: /^Phát Phim Lẻ Thử Nghiệm 001/ });
    await expect(facade).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);
    expect(embeds).toEqual([]);
    await facade.click();
    const iframe = page.locator("iframe");
    await expect(iframe).toHaveCount(1);
    await expect(iframe).toHaveAttribute("src", "https://embed.seed.test/seed-le-001/1");
    // Play records history with the episode (guest: localStorage).
    const history = await page.evaluate(() => JSON.parse(localStorage.getItem("blueflare:history") || "[]"));
    expect(history.map((item: { slug: string }) => item.slug)).toContain("seed-le-001");
  });

  test("a series lists its episodes and ?play=1 opens the facade, not the iframe", async ({ page }) => {
    await gotoSettled(page, "/movie/seed-bo-001?server=0&ep=tap-2&play=1");
    const episodes = page.getByRole("region", { name: "Chọn nguồn Phát" });
    await expect(episodes.getByRole("link")).toHaveText(["1", "2", "3"]);
    await expect(episodes.getByRole("link", { name: "2" })).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("button", { name: /^Phát Phim Bộ Thử Nghiệm 1 - 2/ })).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);
  });

  test("reviews: Xem thêm appends the next page", async ({ page }) => {
    await gotoSettled(page, "/movie/seed-le-001");
    const reviews = page.getByRole("region", { name: /Đánh giá/ });
    const cards = reviews.locator("li");
    await expect(cards).toHaveCount(2);
    await reviews.getByRole("button", { name: "Xem thêm đánh giá" }).click();
    await expect(cards).toHaveCount(4);
    await reviews.getByRole("button", { name: "Xem thêm đánh giá" }).click();
    await expect(cards).toHaveCount(6);
    const authors = await cards.locator("p.truncate").allTextContents();
    expect(new Set(authors).size).toBe(6);
  });

  test("cast → person, person paging keeps returnTo", async ({ page }) => {
    await gotoSettled(page, "/movie/seed-le-001?returnTo=%2Flist%2Fphim-le");
    const cast = page.getByRole("region", { name: "Diễn viên & đạo diễn" });
    await expect(cast.getByText("Trần Thị Đạo")).toBeVisible();
    const actor = cast.getByRole("link", { name: /Nguyễn Văn Diễn/ });
    await expect(actor).toHaveAttribute("href", /^\/person\/[^?]+\?returnTo=%2Flist%2Fphim-le/);
    await actor.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Nguyễn Văn Diễn");
    await expect(page.getByText("30 phim")).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Điều hướng chính" }).getByRole("link", { name: "Phim lẻ" })).toHaveAttribute("aria-current", "page");
    const next = page.getByRole("link", { name: "Trang 2" });
    await expect(next).toHaveAttribute("href", /[?&]returnTo=%2Flist%2Fphim-le/);
    await next.click();
    await expect(page).toHaveURL(/page=2/);
    await expect(page).toHaveURL(/returnTo=%2Flist%2Fphim-le/);
    await expect(page.locator('nav[aria-label="Phân trang"] [aria-current="page"]')).toHaveText("2");
    await expect(page.getByRole("navigation", { name: "Điều hướng chính" }).getByRole("link", { name: "Phim lẻ" })).toHaveAttribute("aria-current", "page");
  });
});

test.describe("search", () => {
  test("results page, suggestions and the empty state", async ({ page, ledger }) => {
    await gotoSettled(page, "/search?q=V%C6%B0%C6%A1ng%20Qu%E1%BB%91c");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Kết quả cho “Vương Quốc”");
    const results = page.getByRole("region", { name: "Kết quả tìm kiếm" });
    await expect(results.getByRole("heading", { level: 2 }).first()).toHaveText("Vương Quốc Bóng Đêm");
    await expect(results.locator("a.bf-media-card").first()).toHaveAttribute("href", /returnTo=%2Fsearch%3Fq%3D/);

    // Suggestions come from the browser catalog client (img.bluesia.net, re-routed to the local API).
    await page.getByRole("button", { name: "Mở tìm kiếm" }).click();
    const input = page.getByPlaceholder("Tên phim, diễn viên hoặc thể loại").last();
    await input.fill("Dòng Sông");
    const suggestion = page.getByRole("link", { name: /Dòng Sông Ký Ức/ }).first();
    await expect(suggestion).toBeVisible();
    expect(ledger.rerouted).toBeGreaterThan(0);
    await input.fill("zzqqxxyy");
    await expect(page.getByText("Không có gợi ý phù hợp.")).toBeVisible();

    await gotoSettled(page, "/search?q=zzqqxxyy");
    await expect(page.getByText("Không tìm thấy kết quả phù hợp.")).toBeVisible();
    await gotoSettled(page, "/search");
    await expect(page.getByText("Nhập tên phim để bắt đầu tìm kiếm.")).toBeVisible();
  });
});

test.describe("guest library", () => {
  test("favorites and history live in localStorage", async ({ page }) => {
    await gotoSettled(page, "/movie/seed-le-003");
    await page.getByRole("button", { name: "Thêm vào danh sách của tôi" }).click();
    await expect(page.getByRole("button", { name: "Bỏ khỏi danh sách của tôi" })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Lưu lịch sử" }).click();
    const stored = await page.evaluate(() => ({
      favorites: JSON.parse(localStorage.getItem("blueflare:favorites") || "[]").map((item: { slug: string }) => item.slug),
      history: JSON.parse(localStorage.getItem("blueflare:history") || "[]").map((item: { slug: string }) => item.slug)
    }));
    expect(stored.favorites).toEqual(["seed-le-003"]);
    expect(stored.history).toContain("seed-le-003");

    await gotoSettled(page, "/favorites");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Danh sách của tôi");
    await expect(page.getByText(LE(3))).toBeVisible();
    await gotoSettled(page, "/history");
    await expect(page.getByText(LE(3))).toBeVisible();

    // Removing it again empties the list.
    await gotoSettled(page, "/movie/seed-le-003");
    await page.getByRole("button", { name: "Bỏ khỏi danh sách của tôi" }).click();
    await gotoSettled(page, "/favorites");
    await expect(page.getByText(LE(3))).toHaveCount(0);
  });
});
