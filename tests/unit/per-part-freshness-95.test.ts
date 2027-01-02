import { describe, expect, it } from "vitest";

/**
 * Per-part metrics freshness (#95): a partial collection is not fresh.
 *
 * Why: the guard read `MAX(collected_date)` over every part, so one part writing rows for
 *   the period hid another part that did not collect, and the fold scored that part from
 *   last month's rows with no warning.
 * What: drives `regenerateRankings()` through an in-memory port whose fold comes from
 *   `foldHistoryRows`, in flag and require mode, for each expected part being the missing
 *   one; checks the healthy 2026-12-06 shape, a key no collector writes, an unreadable
 *   date (unknown), and the wholly stale message.
 *   #610: the history rows name approved fixture packages (`helpers/package-allowlist.ts`).
 * Test: `npx vitest run tests/unit/per-part-freshness-95.test.ts`. No database.
 */

import { CHECKED_PARTS } from "../../lib/metrics-history/check-report";
import {
  foldHistoryRows,
  type MetricsHistoryRow,
  type MetricsHistorySnapshot,
  StaleMetricsError,
} from "../../lib/metrics-history/point-in-time";
import {
  type RankingEntry,
  type RankingPersistencePort,
  type RankingSourceTool,
  regenerateRankings,
} from "../../lib/services/ranking-generation.service";
import { healthyLedger } from "./helpers/collection-ledger";
import { fixtureAllowList, withFixturePackages } from "./helpers/package-allowlist";

const now = () => new Date("2027-01-01T09:00:00Z");
const PERIOD = "2027-01";
const TODAY = "2027-01-01";
const LAST = "2026-12-06";
const PIT = { usePointInTimeMetrics: true } as const;

const TOOLS: RankingSourceTool[] = ["alpha", "bravo", "charlie"].map((slug, i) => ({
  id: `t${i}`,
  name: slug,
  slug,
  category: "code-editor",
  status: "active",
  data: { metrics: { vscode: { installs: (i + 1) * 1_000 } } },
}));

const leaf = (value: number) => ({ value, source: "test", as_of: TODAY });

/** One row per tool and date carrying `parts`; `count` tools from `t0`. */
function rows(date: string, parts: readonly string[], count = 3): MetricsHistoryRow[] {
  return Array.from({ length: count }, (_, i) => ({
    toolId: `t${i}`,
    collectedDate: date,
    metrics: Object.fromEntries(parts.map((part) => [part, { n: leaf(i) }])),
  }));
}

interface FakePort extends RankingPersistencePort {
  saved: RankingEntry[] | null;
  historyCalls: number;
  freshnessCalls: number;
}

function fakePort(historyRows: MetricsHistoryRow[], history?: Map<string, MetricsHistorySnapshot>): FakePort {
  const latest = historyRows.reduce<string | null>((max, r) => (max === null || r.collectedDate > max ? r.collectedDate : max), null);
  const port: FakePort = {
    saved: null,
    historyCalls: 0,
    freshnessCalls: 0,
    loadActiveTools: async () => structuredClone(TOOLS),
    loadCurrentRankings: async () => null,
    saveSnapshot: async ({ data }) => {
      port.saved = data;
    },
    loadMetricsHistoryForPeriod: async () => {
      port.historyCalls++;
      // #610: the rows name fixture packages that this list approves, so the fold keeps every part.
      return history ?? foldHistoryRows(withFixturePackages(historyRows), fixtureAllowList(historyRows.map((r) => r.toolId)));
    },
    loadLatestMetricsCollectedDate: async () => {
      port.freshnessCalls++;
      return latest;
    },
    // #536: every shard ok, so these cases exercise the per-part check alone.
    loadCollectionLedger: async () => healthyLedger(),
  };
  return port;
}

/** Every expected part collected last month; every part but `missing` collected today. */
function partialRows(missing: string): MetricsHistoryRow[] {
  return [...rows(LAST, CHECKED_PARTS), ...rows(TODAY, CHECKED_PARTS.filter((part) => part !== missing))];
}

describe("per-part metrics freshness (#95)", () => {
  it.each(CHECKED_PARTS)("flag mode: %s missing for the period is stale, named, and still publishes", async (missing) => {
    const port = fakePort(partialRows(missing));

    const result = await regenerateRankings({ persistence: port, now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness).toMatchObject({ mode: "flag", status: "stale", latestCollectedDate: TODAY });
    expect(result.staleMetrics).toBe(true);
    expect(result.metricsFreshness.reason).toBe(`partial collection: parts behind period ${PERIOD}: ${missing} (${LAST})`);
    expect(result.metricsFreshness.parts?.[missing]).toEqual({ latestCollectedDate: LAST, fresh: false });
    const freshParts = Object.entries(result.metricsFreshness.parts ?? {}).filter(([, p]) => p.fresh).map(([part]) => part);
    expect(freshParts.sort()).toEqual(CHECKED_PARTS.filter((part) => part !== missing).sort());
    expect(port.saved).not.toBeNull();
  });

  it.each(CHECKED_PARTS)("require mode: %s missing throws StaleMetricsError before any write", async (missing) => {
    const port = fakePort(partialRows(missing));

    const run = regenerateRankings({ persistence: port, now, period: PERIOD, metricsFreshness: "require", ...PIT });

    await expect(run).rejects.toBeInstanceOf(StaleMetricsError);
    await expect(run).rejects.toMatchObject({ freshness: { mode: "require", status: "stale" } });
    expect(port.saved).toBeNull();
  });

  it("healthy 2026-12-06 shape (4, 28, 175, 115 of 204 tools, no open-weight history yet) is fresh", async () => {
    const shape: Record<string, number> = { github: 4, pypi: 28, npm: 175, vscode: 115 };
    const healthy: MetricsHistoryRow[] = Array.from({ length: 204 }, (_, i) => ({
      toolId: `t${i}`,
      collectedDate: LAST,
      // A tool with no mapping for a part simply has no key for it.
      metrics: Object.fromEntries(Object.entries(shape).filter(([, n]) => i < n).map(([part]) => [part, { n: leaf(i) }])),
    }));
    const port = fakePort(healthy);

    const result = await regenerateRankings({ persistence: port, now: () => new Date("2026-12-06T09:00:00Z"), period: "2026-12", ...PIT });

    expect(result.metricsFreshness).toMatchObject({ status: "fresh", reason: null, latestCollectedDate: LAST });
    expect(result.staleMetrics).toBe(false);
    expect(Object.keys(result.metricsFreshness.parts ?? {}).sort()).toEqual(["github", "npm", "pypi", "vscode"]);
    // Bounded cost: one fold read and one MAX read, no per-tool or per-part query.
    expect(port.historyCalls).toBe(1);
    expect(port.freshnessCalls).toBe(1);
  });

  it("a key no scheduled collector writes is never an expected part", async () => {
    const port = fakePort([...rows("2025-03-01", ["legacy_part"]), ...rows(TODAY, CHECKED_PARTS)]);

    const result = await regenerateRankings({ persistence: port, now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness.status).toBe("fresh");
    expect(result.metricsFreshness.parts).not.toHaveProperty("legacy_part");
  });

  it("an unreadable part date is unknown, flagged in flag mode, and refused in require mode", async () => {
    const history = foldHistoryRows(rows(TODAY, CHECKED_PARTS));
    history.get("t0")!.parts["github"] = "not-a-date";
    const flag = fakePort(rows(TODAY, CHECKED_PARTS), history);

    const result = await regenerateRankings({ persistence: flag, now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness).toMatchObject({ status: "unknown", latestCollectedDate: null });
    expect(result.metricsFreshness.reason).toMatch(/github has an unreadable collected_date/);
    expect(result.staleMetrics).toBe(true);
    const require = fakePort(rows(TODAY, CHECKED_PARTS), history);
    await expect(
      regenerateRankings({ persistence: require, now, period: PERIOD, metricsFreshness: "require", ...PIT })
    ).rejects.toMatchObject({ name: "StaleMetricsError", freshness: { status: "unknown" } });
    expect(require.saved).toBeNull();
  });

  it("a wholly stale history keeps its message and lists every part", async () => {
    const port = fakePort(rows(LAST, CHECKED_PARTS));

    const result = await regenerateRankings({ persistence: port, now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness).toMatchObject({
      status: "stale",
      latestCollectedDate: LAST,
      reason: `newest tool_metrics_history snapshot (${LAST}) predates period ${PERIOD}`,
    });
    expect(Object.values(result.metricsFreshness.parts ?? {}).every((p) => !p.fresh)).toBe(true);
  });
});
