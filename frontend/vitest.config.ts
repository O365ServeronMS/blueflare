import { defineConfig } from "vitest/config";
import { resolve } from "path";

// Node is the default environment. A DOM test opts in per file with
// `// @vitest-environment jsdom` on its first line.
// scripts/verify.sh (check_vitest_scope) mirrors these include globs.
export default defineConfig({
  resolve: {
    alias: { "@": resolve(__dirname) },
  },
  test: {
    include: [
      "{lib,src}/**/*.test.{ts,tsx}",
      "components/**/*.test.{ts,tsx}",
    ],
    setupFiles: ["./test/setup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["json-summary", "lcov", "text-summary"],
      reportsDirectory: "./coverage",
      include: ["lib/**", "components/**", "src/**"],
      exclude: ["**/*.test.{ts,tsx}", "**/*.d.{ts,mts}", "**/__fixtures__/**", "src/styles/**"],
      // cluster.mjs main() only runs in a forked process.
      autoAttachSubprocess: true,
    },
  },
});
