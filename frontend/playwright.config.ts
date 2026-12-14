// Browser E2E + UI regression suite. Run it through scripts/e2e.sh, which starts the throwaway
// stack and runs this inside mcr.microsoft.com/playwright:v1.66.0-noble (same version as the
// pinned @playwright/test). Specs live in e2e/ as *.spec.ts, outside the vitest globs.
import { defineConfig } from "@playwright/test";

const baseURL = process.env.E2E_BASE_URL || "http://localhost:3000";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  outputDir: process.env.E2E_OUTPUT_DIR || "/tmp/bf-e2e-results",
  // Specs share one seeded stack and one spec stops the API: run them one at a time, in file order.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
    toHaveScreenshot: { animations: "disabled", caret: "hide", scale: "css", maxDiffPixelRatio: 0.002 }
  },
  snapshotPathTemplate: "{testDir}/__screenshots__/{testFileName}/{arg}-{projectName}{ext}",
  reporter: [["list"]],
  use: {
    baseURL,
    locale: "vi-VN",
    timezoneId: "Asia/Ho_Chi_Minh",
    colorScheme: "dark",
    serviceWorkers: "block",
    trace: "retain-on-failure",
    screenshot: "only-on-failure"
  },
  projects: [
    {
      name: "desktop",
      use: { browserName: "chromium", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 }
    },
    {
      name: "mobile",
      // Layout, screenshots and axe only; the journeys run once, on desktop.
      testMatch: ["**/layout.spec.ts", "**/visual.spec.ts", "**/a11y.spec.ts"],
      use: { browserName: "chromium", viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true }
    }
  ]
});
