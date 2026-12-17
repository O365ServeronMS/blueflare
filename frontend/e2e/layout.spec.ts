// DOM layout assertions, desktop 1440x900 and mobile 390x844 (projects in playwright.config.ts).
import { test, expect, gotoSettled, streamed } from "./fixtures";

const PERSON = "/person/nguyen-van-dien-7700001";

const PAGES = [
  "/",
  "/list/phim-le",
  "/list/phim-le?sort=rating",
  "/list/phim-bo",
  "/list/constructor",
  "/movie/seed-le-001",
  "/movie/seed-le-long-title",
  "/movie/seed-bo-vuong-quoc-phan-1?server=0&ep=tap-1&play=1",
  PERSON,
  "/search?q=Th%E1%BB%AD%20Nghi%E1%BB%87m",
  "/search?q=zzqqxxyy",
  "/favorites",
  "/history",
  "/login",
  "/signup",
  "/movie/seed-khong-ton-tai"
];

test.describe("no horizontal overflow", () => {
  for (const path of PAGES) {
    test(path, async ({ page }) => {
      await gotoSettled(page, path);
      const { scrollWidth, clientWidth, offenders } = await page.evaluate(() => {
        const width = document.documentElement.clientWidth;
        const offenders: string[] = [];
        for (const element of Array.from(document.body.querySelectorAll("*"))) {
          const rect = element.getBoundingClientRect();
          if (rect.width === 0 || rect.right <= width + 1) continue;
          // Elements inside a horizontal scroller (rails, episode strips) may extend past the edge.
          let clipped = false;
          for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            if (style.overflowX !== "visible" && parent.getBoundingClientRect().right <= width + 1) { clipped = true; break; }
          }
          if (!clipped) offenders.push(`${element.tagName.toLowerCase()}.${String(element.className).slice(0, 60)} right=${Math.round(rect.right)}`);
        }
        return { scrollWidth: document.documentElement.scrollWidth, clientWidth: width, offenders: offenders.slice(0, 5) };
      });
      expect(scrollWidth, `document scrollWidth on ${path}; offenders: ${offenders.join(" | ")}`).toBeLessThanOrEqual(clientWidth);
      expect(offenders).toEqual([]);
    });
  }
});

async function playBottom(page: import("@playwright/test").Page, path: string) {
  await gotoSettled(page, path);
  const box = await page.getByRole("link", { name: "Phát", exact: true }).boundingBox();
  expect(box, path).not.toBeNull();
  expect(box!.y, path).toBeGreaterThanOrEqual(0);
  return box!.y + box!.height;
}

test("movie page: the Play button is inside the first viewport", async ({ page }) => {
  const height = page.viewportSize()!.height;
  for (const path of ["/movie/seed-le-001", "/movie/seed-le-diacritics", "/movie/seed-le-score-rt", "/movie/seed-bo-vuong-quoc-phan-1"]) {
    expect(await playBottom(page, path), `${path}: Play bottom within ${height}px`).toBeLessThanOrEqual(height);
  }
});

// Regression: the movie h1 had no clamp, a ~300-char title put Play at 1506 px (1440x900) / 1046 px (390x844).
test("movie page: a very long title keeps the Play button inside the first viewport", async ({ page }) => {
  const height = page.viewportSize()!.height;
  expect(await playBottom(page, "/movie/seed-le-long-title")).toBeLessThanOrEqual(height);
});

test("nav: the active tab is underlined in the server HTML (no flash) and after hydration", async ({ page, request, isMobile }) => {
  test.skip(isMobile, "the tab row is desktop-only (lg:flex); mobile uses the menu");
  const cases: Array<[string, string]> = [["/list/phim-le", "Phim lẻ"], ["/list/phim-bo?page=2", "Phim bộ"], ["/", "Trang chủ"], ["/list/hoat-hinh", "Hoạt hình"]];
  for (const [path, label] of cases) {
    // Server HTML: exactly one tab carries aria-current, the right one.
    const html = await (await request.get(path)).text();
    const current = [...html.matchAll(/<a[^>]*aria-current="page"[^>]*>([^<]*)</g)].map((match) => match[1]);
    expect(current, `SSR aria-current on ${path}`).toEqual([label]);

    await gotoSettled(page, path);
    const nav = page.getByRole("navigation", { name: "Điều hướng chính" });
    const active = nav.getByRole("link", { name: label, exact: true });
    await expect(active).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('a[aria-current="page"]')).toHaveCount(1);
    const underline = await active.evaluate((element) => {
      const after = getComputedStyle(element, "::after");
      const box = element.getBoundingClientRect();
      return { color: after.backgroundColor, height: after.height, position: after.position, width: box.width };
    });
    expect(underline.color).toBe("rgb(228, 49, 42)");
    expect(underline.height).toBe("2px");
    expect(underline.position).toBe("absolute");
  }
  // A movie opened from a list lights that list's tab after hydration, never a different one first.
  const html = await (await request.get("/movie/seed-le-002?returnTo=%2Flist%2Fphim-bo")).text();
  const ssrCurrent = [...html.matchAll(/<a[^>]*aria-current="page"[^>]*>([^<]*)</g)].map((match) => match[1]);
  expect(ssrCurrent.filter((label) => label !== "Phim bộ"), "no wrong tab in the server HTML").toEqual([]);
  await gotoSettled(page, "/movie/seed-le-002?returnTo=%2Flist%2Fphim-bo");
  await expect(page.getByRole("navigation", { name: "Điều hướng chính" }).locator('a[aria-current="page"]')).toHaveText(["Phim bộ"]);
});

test("card meta rows never clip a glyph", async ({ page }) => {
  for (const path of ["/list/phim-le", "/list/phim-le?sort=rating", "/list/phim-bo", "/search?q=Phim"]) {
    await gotoSettled(page, path);
    const clipped = await page.locator(".bf-card-meta").evaluateAll((rows) => {
      const bad: string[] = [];
      for (const row of rows) {
        const box = row.getBoundingClientRect();
        for (const child of Array.from(row.children)) {
          const rect = child.getBoundingClientRect();
          if (rect.width === 0) continue;
          const hiddenBelow = rect.top >= box.bottom - 0.5;
          const inside = rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5 && rect.top >= box.top - 0.5 && rect.bottom <= box.bottom + 0.5;
          if (!inside && !hiddenBelow) bad.push(`${(row.closest("a")?.getAttribute("href") || "").split("?")[0]}: "${child.textContent}"`);
        }
      }
      return bad;
    });
    expect(clipped, path).toEqual([]);
  }
});

test("images keep their aspect box and the list does not shift while they load", async ({ page }) => {
  // Hold every image response until the layout has been measured.
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/i\/[md]\/[0-9a-f-]+\.webp$/, async (route) => { await gate; await route.continue(); });
  await page.addInitScript(() => {
    (window as unknown as { __cls: number }).__cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<PerformanceEntry & { value: number; hadRecentInput: boolean }>) {
        if (!entry.hadRecentInput) (window as unknown as { __cls: number }).__cls += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
  // The two eager posters hold the load event while the gate is shut.
  await page.goto("/list/phim-le", { waitUntil: "domcontentloaded" });
  await streamed(page);
  const frames = page.locator(".bf-poster-frame");
  const before = await frames.evaluateAll((nodes) => nodes.slice(0, 12).map((node) => {
    const rect = node.getBoundingClientRect();
    return { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) };
  }));
  expect(before.length).toBe(12);
  for (const box of before) {
    expect(box.w).toBeGreaterThan(0);
    expect(Math.abs(box.h / box.w - 1.5), `poster frame ${box.w}x${box.h} is 2:3`).toBeLessThan(0.02);
  }
  release();
  await expect.poll(() => page.locator(".bf-poster-frame img").evaluateAll((images) => images.slice(0, 12).every((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0))).toBe(true);
  const after = await frames.evaluateAll((nodes) => nodes.slice(0, 12).map((node) => {
    const rect = node.getBoundingClientRect();
    return { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) };
  }));
  expect(after).toEqual(before);
  expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.02);
  // Only the top row on a phone (the LCP) is eager and high priority; the rest stay lazy.
  const eager = page.locator('.bf-poster-frame img[loading="eager"]');
  expect(await eager.count()).toBe(2);
  expect(await eager.evaluateAll((images) => images.map((img) => img.getAttribute("fetchpriority")))).toEqual(["high", "high"]);
  expect(await page.locator(".bf-poster-frame img").nth(2).getAttribute("loading")).toBe("lazy");
});

test("home: the last rails render their cards near the viewport, keep their links and shift nothing", async ({ page, request }) => {
  // Server HTML: every rail heading (with its link) is there; the deferred rails send placeholders, not cards.
  const html = await (await request.get("/")).text();
  expect(html.match(/class="bf-card-placeholder"/g)?.length ?? 0).toBeGreaterThan(0);
  for (const href of ["/list/phim-le", "/list/phim-bo", "/list/hoat-hinh"]) {
    expect(html, `rail heading link ${href}`).toMatch(new RegExp(`<a href="${href}"[^>]*><h2 id="rail-`));
  }

  await page.addInitScript(() => {
    (window as unknown as { __cls: number }).__cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<PerformanceEntry & { value: number; hadRecentInput: boolean }>) {
        if (!entry.hadRecentInput) (window as unknown as { __cls: number }).__cls += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
  await gotoSettled(page, "/");
  const last = page.locator("section[aria-labelledby^='rail-']").last();
  await expect(last.locator(".bf-card-placeholder").first()).toBeAttached();
  await expect(last.locator("a.bf-media-card")).toHaveCount(0);

  // Scroll down step by step like a reader; each rail swaps in its cards before it is on screen.
  for (let y = 0; y < 4000; y += 300) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(50);
  }
  await expect(page.locator(".bf-card-placeholder")).toHaveCount(0);
  expect(await last.locator("a.bf-media-card").count()).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.01);
});
