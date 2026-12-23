import { describe, expect, it } from "vitest";
import { FRESHNESS_WINDOW_DAYS } from "../../lib/services/automated-ingestion.service";
import { RESOLVER_WINDOW_DAYS, resolveEffectivePublishedDate } from "../../lib/services/published-date-resolver";

/**
 * Why: #575 — the run logs say "outside 14d window" while the #516 criteria text said 30 days,
 * and the gate and the insert-time resolver each held their own literal 14.
 * What: Pins one window: the gate's constant is the resolver's, it is 14 days (the value kept
 * until the owner decides otherwise), and the insert-time refusal names that value.
 * Test: `npx vitest run tests/unit/staleness-window-575.test.ts`.
 */

const NOW = Date.UTC(2026, 11, 21, 6, 0, 0);
const DAY_MS = 86_400_000;

describe("one staleness window (#575)", () => {
  it("is the same 14-day constant at the gate and at insert", () => {
    expect(FRESHNESS_WINDOW_DAYS).toBe(RESOLVER_WINDOW_DAYS);
    expect(FRESHNESS_WINDOW_DAYS).toBe(14);
  });

  it("names that window in the insert-time refusal, one day past it", () => {
    const articleDate = new Date(NOW - (FRESHNESS_WINDOW_DAYS + 1) * DAY_MS).toISOString().slice(0, 10);
    expect(() =>
      resolveEffectivePublishedDate({ articleDate, pageDate: null, discoveredVia: "window", nowMs: NOW })
    ).toThrow(`article date outside ${FRESHNESS_WINDOW_DAYS}d window`);
  });
});
