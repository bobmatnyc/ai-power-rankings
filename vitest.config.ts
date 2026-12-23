import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

/**
 * Vitest configuration for unit tests.
 *
 * Why: The repo had `*.test.ts` files importing from "vitest" but no runner was
 * installed and no config existed, so they never executed. This wires up a
 * Node-environment unit runner and deliberately excludes the Playwright e2e
 * suite (tests/e2e/**, *.spec.ts) so the two test systems stay independent.
 * What: Discovers unit tests under lib/** and i18n/** (where the vitest specs
 * live), resolves the tsconfig `@/*` path alias via vite-tsconfig-paths, and
 * runs them in a Node environment.
 * Test: `npm run test:unit` should discover and execute the lib/i18n vitest
 * suites (e.g. lib/services/automated-ingestion.fallback.test.ts) and report
 * green; Playwright .spec.ts files under tests/ must NOT be picked up.
 */
export default defineConfig({
  plugins: [tsconfigPaths()],
  // tsconfig has `"jsx": "preserve"` for Next.js; tests that import .tsx pages
  // (tests/unit/seo-canonical-origin.test.ts) need the automatic runtime that
  // Next.js itself compiles with, or JSX throws "React is not defined".
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    globals: false,
    // Silence lib/logger(-simple).ts output during the test run (see #76 /
    // lib/logger.test.ts, which asserts this convention). "silent" is a real
    // level supported by logger-simple.ts's shouldLog(), not just a magic
    // string the test expects.
    env: {
      LOG_LEVEL: "silent",
    },
    // #516: no unit test reads a real vendor feed.
    // #575: no unit test opens a real page connection or DNS query.
    setupFiles: ["tests/unit/setup/no-feed-network.ts", "tests/unit/setup/no-page-network.ts"],
    // #502: run PGlite's initdb once per run; tests restore the dumped cluster via
    // tests/unit/fixtures/pglite-template.ts instead of paying initdb per database.
    globalSetup: ["tests/unit/setup/pglite-template.global.ts"],
    // Vitest unit tests live under lib/**, i18n/**, and tests/** (the latter
    // holds hand-written unit specs such as ranking-changes-counter and
    // semantic-duplicate-detection). The Playwright suite stays separate via
    // the *.spec.ts + tests/e2e exclusions below, so only *.test.ts runs here.
    // #175: tests/**/*.test.tsx holds component interaction tests; each such
    // file opts into jsdom with a `// @vitest-environment jsdom` docblock.
    include: ["lib/**/*.test.ts", "i18n/**/*.test.ts", "tests/**/*.test.ts", "tests/**/*.test.tsx"],
    exclude: [
      "**/node_modules/**",
      "**/.next/**",
      "tests/e2e/**",
      "**/*.spec.ts",
    ],
  },
});
