import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";

/**
 * Shard-level metrics freshness from the collection ledger (#536).
 *
 * Why: the per-part check (#95) calls a part fresh when any of its shards wrote rows, so one
 *   failed shard's tools were scored from last month's rows with no `[CRON WARNING]`.
 * What: drives `regenerateRankings()` through an in-memory port whose history is fresh for every
 *   part, with one shard of each part failed or missing in the ledger (flag: stale, named, publishes;
 *   require: refused before any write); the healthy 16/16 shape (fresh, one ledger read); a failed
 *   ledger read and a port with no ledger reader (unknown); a live-scored run (not_applicable, no
 *   read); the rendered ledger SQL; and the read-only compare showing the shard read.
 * Test: `npx vitest run tests/unit/shard-freshness-536.test.ts`. No database.
 */

import { COLLECTOR_PARTS, SHARD_COUNTS } from "../../lib/metrics-collectors/registry";
import { CHECKED_PARTS } from "../../lib/metrics-history/check-report";
import {
  assessLedgerShards,
  foldHistoryRows,
  type LedgerShardRow,
  type MetricsHistoryRow,
  StaleMetricsError,
} from "../../lib/metrics-history/point-in-time";
import { selectCollectionLedger } from "../../lib/metrics-history/read";
import { comparePeriod, renderCompareSummary } from "../../lib/rankings/point-in-time-compare";
import { createReadOnlyComparePersistence, verifiedReadOnlyRunner } from "../../lib/rankings/point-in-time-compare-source";
import { resolvePublishScoring } from "../../lib/rankings/publish-active";
import { loadCheckedInScoringProfiles } from "../../lib/scoring-profiles";
import {
  type RankingEntry,
  type RankingPersistencePort,
  type RankingSourceTool,
  regenerateRankings,
} from "../../lib/services/ranking-generation.service";
import { type CompareFixture, fixtureDriver } from "../../scripts/compare-point-in-time";
import { healthyLedger } from "./helpers/collection-ledger";

vi.mock("@/lib/cache/invalidation.service", () => ({ invalidateRankingsCache: vi.fn() }));

const now = () => new Date("2027-01-01T09:00:00Z");
const PERIOD = "2027-01";
const TODAY = "2027-01-01";
const PIT = { usePointInTimeMetrics: true } as const;

const TOOLS: RankingSourceTool[] = ["alpha", "bravo", "charlie"].map((slug, i) => ({
  id: `t${i}`,
  name: slug,
  slug,
  category: "code-editor",
  status: "active",
  data: { metrics: { vscode: { installs: (i + 1) * 1_000 } } },
}));

/** Every expected part collected today for every tool: the per-part check alone reads fresh. */
const FRESH_ROWS: MetricsHistoryRow[] = TOOLS.map((tool, i) => ({
  toolId: tool.id,
  collectedDate: TODAY,
  metrics: Object.fromEntries(CHECKED_PARTS.map((part) => [part, { n: { value: i, source: "test", as_of: TODAY } }])),
}));

interface FakePort extends RankingPersistencePort {
  saved: RankingEntry[] | null;
  ledgerCalls: string[];
}

function fakePort(ledger: LedgerShardRow[] | Error | "absent"): FakePort {
  const port: FakePort = {
    saved: null,
    ledgerCalls: [],
    loadActiveTools: async () => structuredClone(TOOLS),
    loadCurrentRankings: async () => null,
    saveSnapshot: async ({ data }) => {
      port.saved = data;
    },
    loadMetricsHistoryForPeriod: async () => foldHistoryRows(FRESH_ROWS),
    loadLatestMetricsCollectedDate: async () => TODAY,
  };
  if (ledger !== "absent") {
    port.loadCollectionLedger = async (period) => {
      port.ledgerCalls.push(period);
      if (ledger instanceof Error) throw ledger;
      return ledger;
    };
  }
  return port;
}

/** One case per part: its last shard failed, or its first shard has no ledger row. */
const BROKEN = COLLECTOR_PARTS.flatMap((part) => {
  const of = SHARD_COUNTS[part];
  return [
    { part, key: `${part}/${of - 1}`, status: "failed" as string | null, named: `${part} shard ${of - 1}/${of} (failed)` },
    { part, key: `${part}/0`, status: null as string | null, named: `${part} shard 0/${of} (no ledger row)` },
  ];
});

describe("shard-level metrics freshness (#536)", () => {
  it.each(BROKEN)("flag mode: $named is stale, named, and still publishes", async ({ key, status, named }) => {
    const port = fakePort(healthyLedger({ [key]: status }));

    const result = await regenerateRankings({ persistence: port, now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness).toMatchObject({ mode: "flag", status: "stale", latestCollectedDate: TODAY });
    expect(result.metricsFreshness.reason).toBe(`collection ledger: 15/16 shards ok in period ${PERIOD}; not ok: ${named}`);
    expect(result.metricsFreshness.shards).toEqual({ expected: 16, ok: 15, notOk: [named] });
    // Every part is in the period by date: only the ledger sees the failed shard.
    expect(Object.values(result.metricsFreshness.parts ?? {}).every((p) => p.fresh)).toBe(true);
    expect(result.staleMetrics).toBe(true);
    expect(port.saved).not.toBeNull();
  });

  it.each(BROKEN)("require mode: $named throws StaleMetricsError before any write", async ({ key, status }) => {
    const port = fakePort(healthyLedger({ [key]: status }));

    const run = regenerateRankings({ persistence: port, now, period: PERIOD, metricsFreshness: "require", ...PIT });

    await expect(run).rejects.toBeInstanceOf(StaleMetricsError);
    await expect(run).rejects.toMatchObject({ freshness: { mode: "require", status: "stale" } });
    expect(port.saved).toBeNull();
  });

  it("healthy 2026-12-06 shape: 16/16 shards ok is fresh, from one ledger read for the period", async () => {
    const port = fakePort(healthyLedger());

    const result = await regenerateRankings({ persistence: port, now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness).toMatchObject({ status: "fresh", reason: null, shards: { expected: 16, ok: 16, notOk: [] } });
    expect(result.staleMetrics).toBe(false);
    expect(port.ledgerCalls).toEqual([PERIOD]);
  });

  it("a failed ledger read is unknown, never fresh: flagged in flag mode, refused in require mode", async () => {
    const flag = fakePort(new Error("connection reset"));

    const result = await regenerateRankings({ persistence: flag, now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness).toMatchObject({ status: "unknown", reason: "collection ledger read failed: connection reset" });
    expect(result.staleMetrics).toBe(true);
    expect(flag.saved).not.toBeNull();
    const require = fakePort(new Error("connection reset"));
    await expect(
      regenerateRankings({ persistence: require, now, period: PERIOD, metricsFreshness: "require", ...PIT })
    ).rejects.toMatchObject({ name: "StaleMetricsError", freshness: { status: "unknown" } });
    expect(require.saved).toBeNull();
  });

  it("a port with no ledger reader is unknown, never fresh", async () => {
    const result = await regenerateRankings({ persistence: fakePort("absent"), now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness).toMatchObject({ status: "unknown", reason: "persistence port has no collection-ledger reader" });
  });

  it("a ledger row with an unreadable shard is unknown", async () => {
    const rows = [...healthyLedger(), { collector: "npm", shard: null as unknown as number, status: "ok" }];

    const result = await regenerateRankings({ persistence: fakePort(rows), now, period: PERIOD, ...PIT });

    expect(result.metricsFreshness.status).toBe("unknown");
    expect(result.metricsFreshness.reason).toMatch(/npm has an unreadable shard/);
  });

  it("a live-scored run is not_applicable and reads no ledger", async () => {
    const port = fakePort(healthyLedger({ "github/3": "failed" }));

    const result = await regenerateRankings({ persistence: port, now, period: PERIOD });

    expect(result.metricsFreshness.status).toBe("not_applicable");
    expect(port.ledgerCalls).toEqual([]);
  });
});

describe("assessLedgerShards (#536)", () => {
  it("an ok re-run of a failed shard counts; other collectors and out-of-range shards are ignored", () => {
    const rows: LedgerShardRow[] = [
      ...healthyLedger({ "github/2": "failed" }),
      { collector: "github", shard: 2, status: "ok" },
      { collector: "huggingface", shard: 0, status: "failed" },
      { collector: "npm", shard: 9, status: "failed" },
    ];
    expect(assessLedgerShards(rows)).toEqual({ expected: 16, ok: 16, notOk: [] });
  });

  it("a partial shard is not ok, as in the coverage check", () => {
    expect(assessLedgerShards(healthyLedger({ "vscode/1": "partial" })).notOk).toEqual(["vscode shard 1/4 (partial)"]);
  });
});

describe("ledger read SQL (#536)", () => {
  it("one SELECT of the period's ledger rows", async () => {
    const statements: Array<{ text: string; params: unknown[] }> = [];
    const db = drizzle(async (text: string, params: unknown[]) => {
      statements.push({ text, params });
      return { rows: [["github", 0, "ok"]] };
    });

    const rows = await selectCollectionLedger(db, PERIOD);

    expect(statements).toHaveLength(1);
    expect(statements[0]!.text).toMatch(
      /^select "collector", "shard", "status" from "metrics_collection_runs" where "metrics_collection_runs"\."period" = \$1$/
    );
    expect(statements[0]!.params).toEqual([PERIOD]);
    expect(rows).toEqual([{ collector: "github", shard: 0, status: "ok" }]);
  });
});

describe("read-only compare shows the shard read (#536)", () => {
  const FIXTURE = JSON.parse(readFileSync("tests/fixtures/point-in-time-compare-95.json", "utf8")) as CompareFixture;
  const SCORING = resolvePublishScoring(loadCheckedInScoringProfiles());
  const NOW = new Date("2026-11-02T00:00:00Z");

  async function compare(fixture: CompareFixture) {
    const port = createReadOnlyComparePersistence(verifiedReadOnlyRunner(fixtureDriver(fixture)));
    const { aggregate } = await comparePeriod({ persistence: port, period: "2026-11", now: NOW, scoring: SCORING });
    return { aggregate, summary: renderCompareSummary([aggregate]) };
  }

  it("a healthy ledger prints 16/16 shards ok", async () => {
    const { aggregate, summary } = await compare(FIXTURE);

    expect(aggregate.freshness).toMatchObject({ status: "fresh", shards: { expected: 16, ok: 16 } });
    expect(summary).toContain("- Freshness: fresh; newest collected_date 2026-11-01; ledger shards 16/16 ok");
  });

  it("a failed shard prints 15/16 and names the shard", async () => {
    const ledger = (FIXTURE.ledger ?? []).map((row) =>
      row.collector === "github" && row["shard"] === 3 ? { ...row, status: "failed" } : row
    );

    const { aggregate, summary } = await compare({ ...FIXTURE, ledger });

    expect(aggregate.freshness).toMatchObject({ status: "stale", shards: { expected: 16, ok: 15 } });
    expect(summary).toContain("ledger shards 15/16 ok (collection ledger: 15/16 shards ok in period 2026-11; not ok: github shard 3/6 (failed))");
  });
});
