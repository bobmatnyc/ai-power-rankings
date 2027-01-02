import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The ranking publish hold, and the January 2027 publish after it was lifted (#607).
 *
 * Why: a held period must write nothing, and with the hold lifted January 2027 must publish.
 * What: drives the cron route through the real `publishActiveRankings()` over the in-memory
 *   Drizzle stand-in, with a pinned clock and a stubbed `fetch`. The hold cases set the hold
 *   themselves; every other case runs with the checked-in `HELD_PERIOD`.
 * Test: `npx vitest run tests/unit/january-publish-hold-607.test.ts`. No network, no database.
 */

const db = vi.hoisted(() => ({ client: null as unknown }));
const hold = vi.hoisted(() => ({ period: null as string | null }));
const nextCache = vi.hoisted(() => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("../../lib/db/connection", () => ({ getDb: () => db.client }));
vi.mock("../../lib/rankings/publish-hold", () => ({
  get HELD_PERIOD() {
    return hold.period;
  },
}));
vi.mock("next/cache", () => ({ ...nextCache, unstable_cache: <T,>(fn: T) => fn }));
vi.mock("../../lib/metrics-history/read", () => ({
  selectMetricsHistoryRows: async () => [],
  selectLatestCollectedDate: async () => null,
  selectCollectionLedger: async () => [],
}));

import { GET as cronGET } from "../../app/api/cron/regenerate-rankings/route";
import { loggers } from "../../lib/logger";
import { createFakeRankingsDb, rankingRow } from "../../lib/services/__fixtures__/fake-rankings-db";

const { HELD_PERIOD: CHECKED_IN_HOLD } = await vi.importActual<typeof import("../../lib/rankings/publish-hold")>(
  "../../lib/rankings/publish-hold"
);

const stamp = new Date("2026-12-01T09:00:00Z");
const DECEMBER = (["harness", "model", "productivity"] as const).map((list) =>
  rankingRow({ id: `2026-12-${list}`, period: "2026-12", list, isCurrent: true, publishedAt: stamp, data: [{ tool_id: list, rank: 1 }] })
);
const TOOLS = (["harness", "model", "productivity"] as const).map((kind) => ({
  id: kind,
  name: `Tool ${kind}`,
  slug: `${kind}-slug`,
  category: "other",
  status: "active",
  kind,
  data: { info: { description: kind }, metrics: { users: 1000 } },
  createdAt: stamp,
  updatedAt: stamp,
}));

let fake: ReturnType<typeof createFakeRankingsDb>;
let fetchMock: ReturnType<typeof vi.fn>;

function cronAt(iso: string, secret = "s") {
  vi.setSystemTime(new Date(iso));
  return cronGET(
    new Request("https://example.test/api/cron/regenerate-rankings", { headers: { authorization: `Bearer ${secret}` } })
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  hold.period = CHECKED_IN_HOLD;
  fake = createFakeRankingsDb({ rankings: structuredClone(DECEMBER), tools: structuredClone(TOOLS) });
  db.client = fake.client;
  nextCache.revalidatePath.mockClear();
  nextCache.revalidateTag.mockClear();
  vi.stubEnv("CRON_SECRET", "s");
  vi.stubEnv("ALERT_WEBHOOK_URL", "https://alerts.example.test/hook");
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

describe("a held period (#607)", () => {
  beforeEach(() => {
    hold.period = "2027-01";
  });

  it.each(["2027-01-01T00:00:00.000Z", "2027-01-01T09:00:00.000Z", "2027-01-31T23:59:59.999Z"])(
    "an authorized run at %s is refused: no write, no purge, no alert, December stays current",
    async (iso) => {
      const warn = vi.spyOn(loggers.api, "warn");

      const response = await cronAt(iso);

      expect(response.status).toBe(423);
      expect(await response.json()).toEqual({
        success: false,
        held: true,
        error: "Ranking publish is on hold for this period",
        period: "2027-01",
      });
      expect(fake.state.writes).toEqual([]);
      expect(fake.state.rankings).toEqual(DECEMBER);
      expect(nextCache.revalidateTag).not.toHaveBeenCalled();
      expect(nextCache.revalidatePath).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("on hold"), { period: "2027-01" });
    }
  );
});

describe("runs the hold does not cover (#607)", () => {
  it("a run that passes the check in December and publishes in January writes December only", async () => {
    // The route logs this line after the hold check and before the publish; the clock rolls over there.
    let rolledOver = false;
    vi.spyOn(loggers.api, "info").mockImplementation((message: unknown) => {
      if (message !== "Cron: Starting ranking regeneration") return;
      rolledOver = true;
      vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
    });

    const response = await cronAt("2026-12-31T23:59:59.999Z");

    expect(rolledOver).toBe(true);
    expect(new Date().toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(fake.state.rankings.filter((r) => r.period === "2027-01")).toEqual([]);
    expect(fake.state.rankings.filter((r) => r.isCurrent).map((r) => r.period)).toEqual(["2026-12", "2026-12", "2026-12"]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, period: "2026-12", point_in_time: null });
  });

  it("an unauthorized January call is still a 401", async () => {
    expect((await cronAt("2027-01-01T09:00:00.000Z", "wrong")).status).toBe(401);
    expect(fake.state.writes).toEqual([]);
  });

  it.each([
    ["2026-12-31T23:59:59.999Z", "2026-12", false],
    ["2027-01-01T00:00:00.000Z", "2027-01", false],
    ["2027-01-01T09:00:00.000Z", "2027-01", false],
    ["2027-01-31T23:59:59.999Z", "2027-01", false],
    ["2027-02-01T09:00:00.000Z", "2027-02", true],
    ["2028-01-01T09:00:00.000Z", "2028-01", true],
  ])("a run at %s publishes %s (point-in-time: %s)", async (iso, period, pointInTime) => {
    const response = await cronAt(iso);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ success: true, period });
    expect(body.point_in_time !== null).toBe(pointInTime);
    expect(fake.state.rankings.filter((r) => r.isCurrent).map((r) => r.period)).toEqual([period, period, period]);
    expect(nextCache.revalidateTag).toHaveBeenCalledWith("rankings");
  });
});
