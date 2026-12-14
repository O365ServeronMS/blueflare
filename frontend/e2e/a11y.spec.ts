// Accessibility: axe-core on the main pages, desktop and mobile. Only `critical` violations fail;
// the rest are printed and attached to the test (annotation "axe").
import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSettled } from "./fixtures";

const PAGES: Array<[string, string]> = [
  ["home", "/"],
  ["list", "/list/phim-le"],
  ["list-rating", "/list/phim-le?sort=rating"],
  ["movie", "/movie/seed-le-001"],
  ["person", "/person/nguyen-van-dien-7700001"],
  ["search", "/search?q=V%C6%B0%C6%A1ng%20Qu%E1%BB%91c"],
  ["login", "/login"],
  ["signup", "/signup"],
  ["favorites", "/favorites"]
];

for (const [name, path] of PAGES) {
  test(`axe ${name}`, async ({ page }, testInfo) => {
    await gotoSettled(page, path);
    const results = await new AxeBuilder({ page }).analyze();
    const summary = results.violations.map((violation) => `${violation.impact} ${violation.id} (${violation.nodes.length}): ${violation.nodes.slice(0, 3).map((node) => node.target.join(" ")).join(" | ")}`);
    if (summary.length) {
      testInfo.annotations.push({ type: "axe", description: summary.join("\n") });
      console.log(`[axe ${testInfo.project.name} ${name}] ${summary.join("\n  ")}`);
    }
    const critical = results.violations.filter((violation) => violation.impact === "critical");
    expect(critical.map((violation) => `${violation.id}: ${violation.help} -> ${violation.nodes.map((node) => node.target.join(" ")).join(" | ")}`)).toEqual([]);
  });
}
