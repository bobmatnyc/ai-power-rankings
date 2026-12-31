import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The monthly cron turns point-in-time metrics on from the 2027-02 period (#95).
 *
 * Why: the public rankings are scored from `tool_metrics_history` from the 2027-02-01 publish on;
 *   every earlier period, 2027-01 included, keeps scoring live `tools.data`. The rule must read the period the run
 *   publishes, and a history refusal on that path must never turn into a live-scored publish.
 * What: drives the cron route through the real `publishActiveRankings()` against the in-memory
 *   Drizzle stand-in (`fake-rankings-db`). The history read module is replaced by spies, the
 *   publish module is wrapped to record its options, the clock is pinned (Date only) and
 *   `fetch` is stubbed.
 * Test: `npx vitest run tests/unit/point-in-time-cron-flag-95.test.ts`. No network, no database.
 */

// #607: 2027-01 is on hold; these cases pin how it scores once the hold is lifted.
vi.mock("../../lib/rankings/publish-hold", () => ({ HELD_PERIOD: null }));

const db = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("../../lib/db/connection", () => ({ getDb: () => db.client }));

vi.mock("next/cache", () => ({
  revalidateTag: () => {},
  revalidatePath: () => {},
  unstable_cache: <T,>(fn: T) => fn,
}));

const history = vi.hoisted(() => ({
  rows: vi.fn(async (): Promise<unknown[]> => []),
  latest: vi.fn(async (): Promise<string | null> => null),
  ledger: vi.fn(async (): Promise<unknown[]> => []),
}));
vi.mock("../../lib/metrics-history/read", () => ({
  selectMetricsHistoryRows: history.rows,
  selectLatestCollectedDate: history.latest,
  selectCollectionLedger: history.ledger,
}));

const publish = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("../../lib/rankings/publish-active", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/rankings/publish-active")>();
  return {
    ...actual,
    publishActiveRankings: (...args: Parameters<typeof actual.publishActiveRankings>) => {
      publish.calls.push(args[0]);
      return actual.publishActiveRankings(...args);
    },
  };
});

import { GET as cronGET } from "../../app/api/cron/regenerate-rankings/route";
import { loggers } from "../../lib/logger";
import {
  createFakeRankingsDb,
  type FakeRankingRow,
  type FakeToolRow,
  rankingRow,
} from "../../lib/services/__fixtures__/fake-rankings-db";
import { healthyLedger } from "./helpers/collection-ledger";

const WEBHOOK = "https://alerts.example.test/hook";
const stamp = new Date("2026-01-01T00:00:00Z");
const FIRST_RUN = "2027-02-01T09:00:00.000Z";

function tool(id: string, kind: string, users: number): FakeToolRow {
  return {
    id,
    name: `Tool ${id}`,
    slug: `${id}-slug`,
    category: "other",
    status: "active",
    kind,
    data: { info: { description: id }, metrics: { users } },
    createdAt: stamp,
    updatedAt: stamp,
  };
}

const TOOLS = [tool("h1", "harness", 900_000), tool("m1", "model", 800_000), tool("p1", "productivity", 500_000)];

const PUBLISHED: FakeRankingRow = rankingRow({
  id: "published-2026-12",
  period: "2026-12",
  list: "harness",
  isCurrent: true,
  publishedAt: stamp,
  data: [{ tool_id: "h1", rank: 1 }],
});

/** One history row for h1 collected on `date`. */
const h1Row = (date: string) => ({
  toolId: "h1",
  collectedDate: date,
  metrics: { github: { stars: { value: 1234, source: "github", as_of: date } } },
});

const cron = () =>
  cronGET(new Request("https://example.test/api/cron/regenerate-rankings", { headers: { authorization: "Bearer s" } }));

let fake: ReturnType<typeof createFakeRankingsDb>;
let fetchMock: ReturnType<typeof vi.fn>;
const webhookTexts = () =>
  fetchMock.mock.calls
    .filter(([url]) => url === WEBHOOK)
    .map(([, init]) => JSON.parse((init as RequestInit).body as string).text as string);

function at(iso: string): void {
  vi.setSystemTime(new Date(iso));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  fake = createFakeRankingsDb({
    rankings: [structuredClone(PUBLISHED)],
    tools: structuredClone(TOOLS),
  });
  db.client = fake.client;
  publish.calls = [];
  history.rows.mockReset().mockResolvedValue([]);
  history.latest.mockReset().mockResolvedValue(null);
  // #536: every shard ok, so these cases exercise the date check alone.
  history.ledger.mockReset().mockResolvedValue(healthyLedger());
  vi.stubEnv("CRON_SECRET", "s");
  vi.stubEnv("ALERT_WEBHOOK_URL", WEBHOOK);
  vi.stubEnv("RANKINGS_REQUIRE_FRESH_METRICS", undefined);
  fetchMock = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the cron's point-in-time boundary (#95)", () => {
  it.each([
    ["2026-12-01T09:00:00.000Z", "2026-12"],
    ["2026-12-31T23:59:59.999Z", "2026-12"],
    ["2027-01-01T00:00:00.000Z", "2027-01"],
    ["2027-01-01T09:00:00.000Z", "2027-01"],
    ["2027-01-31T23:59:59.999Z", "2027-01"],
  ])("a run at %s (period %s) scores live, exactly as before", async (iso, period) => {
    at(iso);

    const response = await cron();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(publish.calls).toEqual([{ period }]);
    expect(body.period).toBe(period);
    expect(body.point_in_time).toBeNull();
    expect(body.metrics_freshness).toMatchObject({ mode: "flag", status: "not_applicable" });
    expect(history.rows).not.toHaveBeenCalled();
    expect(history.latest).not.toHaveBeenCalled();
  });

  it("2027-01 publishes the boards 2026-12 would, even with fresh history and require mode on (#95)", async () => {
    // Fresh January history: a run that read it would stamp and score h1 differently.
    history.rows.mockResolvedValue([h1Row("2027-01-01")]);
    history.latest.mockResolvedValue("2027-01-01");
    vi.stubEnv("RANKINGS_REQUIRE_FRESH_METRICS", "true");
    const boards: unknown[] = [];
    for (const [iso, period] of [
      ["2026-12-31T23:59:59.999Z", "2026-12"],
      ["2027-01-01T00:00:00.000Z", "2027-01"],
    ] as const) {
      const run = createFakeRankingsDb({ rankings: [], tools: structuredClone(TOOLS) });
      db.client = run.client;
      at(iso);
      const response = await cron();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        period,
        stale_metrics: false,
        metrics_freshness: { mode: "require", status: "not_applicable" },
      });
      boards.push(run.state.rankings.map(({ list, data }) => ({ list, data })));
    }

    expect(boards[0]).toHaveLength(3);
    expect(boards[1]).toEqual(boards[0]);
    expect(webhookTexts()).toEqual([]);
  });

  it.each([
    ["2027-02-01T00:00:00.000Z", "2027-02"],
    [FIRST_RUN, "2027-02"],
    ["2027-12-01T09:00:00.000Z", "2027-12"],
    ["2028-01-01T09:00:00.000Z", "2028-01"],
  ])("a run at %s requests point-in-time metrics for period %s", async (iso, period) => {
    at(iso);
    history.rows.mockResolvedValue([h1Row(`${period}-01`)]);
    history.latest.mockResolvedValue(`${period}-01`);

    const response = await cron();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(publish.calls).toEqual([{ period, usePointInTimeMetrics: true }]);
    expect(history.rows).toHaveBeenCalledWith(expect.anything(), period);
    expect(body).toMatchObject({
      period,
      stale_metrics: false,
      metrics_freshness: { mode: "flag", status: "fresh", latestCollectedDate: `${period}-01` },
      point_in_time: { period, applied: true, snapshotTools: 1, fallbackTools: ["m1-slug", "p1-slug"] },
    });
    expect(webhookTexts()).toEqual([]);
  });

  it("the completion log of the first run states that point-in-time applied", async () => {
    at(FIRST_RUN);
    history.rows.mockResolvedValue([h1Row("2027-02-01")]);
    history.latest.mockResolvedValue("2027-02-01");
    const info = vi.spyOn(loggers.api, "info");

    expect((await cron()).status).toBe(200);
    expect(info).toHaveBeenCalledWith(
      "Cron: Ranking regeneration complete",
      expect.objectContaining({ period: "2027-02", pointInTime: expect.objectContaining({ applied: true, snapshotTools: 1 }) })
    );
  });
});

describe("history refusals on the first point-in-time run (#95)", () => {
  it("a failed history read is a 500 with a FAILURE alert; nothing is published", async () => {
    at(FIRST_RUN);
    history.rows.mockRejectedValue(new Error("connection reset"));

    const response = await cron();
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toMatchObject({ success: false, details: expect.stringMatching(/2027-02 could not be read/) });
    expect(webhookTexts()).toEqual(["[CRON FAILURE] /api/cron/regenerate-rankings"]);
    expect(fake.state.writes).toEqual([]);
    expect(fake.state.rankings).toEqual([PUBLISHED]);
  });

  it("require mode: a stale snapshot is a 409 with a FAILURE alert, never a WARNING and a publish", async () => {
    at(FIRST_RUN);
    vi.stubEnv("RANKINGS_REQUIRE_FRESH_METRICS", "true");
    history.rows.mockResolvedValue([h1Row("2026-12-06")]);
    history.latest.mockResolvedValue("2026-12-06");

    const response = await cron();
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({ success: false, period: "2027-02", metrics_freshness: { status: "stale" } });
    expect(publish.calls).toEqual([{ period: "2027-02", usePointInTimeMetrics: true, metricsFreshness: "require" }]);
    expect(webhookTexts()).toEqual(["[CRON FAILURE] /api/cron/regenerate-rankings"]);
    expect(fake.state.writes).toEqual([]);
    expect(fake.state.rankings).toEqual([PUBLISHED]);
  });

  // #95: flag mode (RANKINGS_REQUIRE_FRESH_METRICS unset) publishes a stale or missing snapshot
  // with a WARNING, as the service's freshness guard defines. Pinned here, not changed.
  it.each([
    ["stale snapshot", [h1Row("2026-12-06")], "2026-12-06", 1],
    ["no history at all", [], null, 0],
  ])("flag mode, %s: publishes, reports stale and point_in_time, sends a WARNING", async (_, rows, latest, fromHistory) => {
    at(FIRST_RUN);
    history.rows.mockResolvedValue(rows);
    history.latest.mockResolvedValue(latest);

    const response = await cron();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      stale_metrics: true,
      metrics_freshness: { mode: "flag", status: "stale", latestCollectedDate: latest },
      point_in_time: { applied: true, snapshotTools: fromHistory },
    });
    expect(webhookTexts()).toEqual(["[CRON WARNING] /api/cron/regenerate-rankings"]);
    expect(fake.state.writes.length).toBeGreaterThan(0);
  });
});
