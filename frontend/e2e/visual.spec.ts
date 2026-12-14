// Screenshot comparison of the main pages, desktop and mobile (14 baselines under
// e2e/__screenshots__/visual.spec.ts/). Refresh them with `scripts/e2e.sh --update-snapshots`.
// Deterministic by construction: seeded catalog and synthetic images, a frozen page clock,
// reduced motion (the hero stops rotating), animations and the caret disabled, the first viewport only.
import { test, expect, gotoSettled, imagesSettled } from "./fixtures";

const FROZEN = new Date("2026-06-15T09:00:00+07:00");

const SHOTS: Array<[string, string]> = [
  ["home", "/"],
  ["list", "/list/phim-le"],
  ["list-rating", "/list/phim-le?sort=rating"],
  ["movie", "/movie/seed-le-001"],
  ["movie-long-title", "/movie/seed-le-long-title"],
  ["person", "/person/nguyen-van-dien-7700001"],
  ["search", "/search?q=V%C6%B0%C6%A1ng%20Qu%E1%BB%91c"]
];

test.use({ reducedMotion: "reduce" });

for (const [name, path] of SHOTS) {
  test(`screenshot ${name}`, async ({ page }) => {
    await page.clock.install({ time: FROZEN });
    // The guest account check (GET /api/me -> 401) must have answered: the nav slot is final then.
    const account = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/me");
    await gotoSettled(page, path);
    await account;
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.clock.pauseAt(FROZEN.getTime() + 60_000);
    await imagesSettled(page);
    await expect(page).toHaveScreenshot(`${name}.png`);
  });
}
