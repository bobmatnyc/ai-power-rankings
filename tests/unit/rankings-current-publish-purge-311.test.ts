import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A publish purges the cached `/api/rankings/current` board (#311).
 *
 * Why: the route caches its board in memory and sent a public `s-maxage`, while
 *   the monthly publish (`GET /api/cron/regenerate-rankings`) cleared neither, so
 *   the next read after a publish could serve the previous month.
 * What: over the in-memory rankings DB stand-in, publishes run through the cron
 *   route with `regenerateRankings()` stubbed to write (or fail to write) the
 *   current row. A committed publish makes the next read return the new month; a
 *   failed one purges nothing; a read with no publish in between is served from
 *   the cache; no response may be stored by a shared cache.
 * Test: `npx vitest run tests/unit/rankings-current-publish-purge-311.test.ts`.
 */

const db = vi.hoisted(() => ({ client: null as unknown }));
const publish = vi.hoisted(() => ({ impl: async (): Promise<unknown> => ({}) }));
const nextCache = vi.hoisted(() => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

vi.mock("next/cache", () => nextCache);
// #607: this file runs on the real clock, so the January 2027 hold must not reach it.
vi.mock("../../lib/rankings/publish-hold", () => ({ HELD_PERIOD: null }));
vi.mock("../../lib/db/connection", () => ({ getDb: () => db.client }));
vi.mock("../../lib/db/repositories/tools.repository", () => ({
  ToolsRepository: class {
    findByIds = async () => [];
    findBySlugs = async () => [];
  },
}));
const board311 = vi.hoisted(() => ({ load: async (): Promise<unknown> => null }));
vi.mock("../../lib/rankings/current-rankings", () => ({ loadCurrentRankings: () => board311.load() }));
vi.mock("../../lib/services/ranking-generation.service", async () => {
  // #95 step 7: the cron route also imports the freshness-mode parser and StaleMetricsError from here.
  const pit = await vi.importActual<typeof import("../../lib/metrics-history/point-in-time")>(
    "../../lib/metrics-history/point-in-time"
  );
  // #95: the route reads the publish period through toPeriod.
  const service = await vi.importActual<typeof import("../../lib/services/ranking-generation.service")>(
    "../../lib/services/ranking-generation.service"
  );
  return {
    toPeriod: service.toPeriod,
    RankingGenerationInProgressError: class extends Error {
      period = "";
    },
    regenerateRankings: () => publish.impl(),
    freshnessModeFromEnv: pit.freshnessModeFromEnv,
    StaleMetricsError: pit.StaleMetricsError,
  };
});
// #185: the cron route publishes through publishActiveRankings(), so the stub sits there.
vi.mock("../../lib/rankings/publish-active", () => ({ publishActiveRankings: () => publish.impl() }));

import { GET as cronPublish } from "../../app/api/cron/regenerate-rankings/route";
import { GET as readCurrent } from "../../app/api/rankings/current/route";
import { GET as readRankings } from "../../app/api/rankings/route";
import { clearCache } from "../../lib/memory-cache";
import { createFakeRankingsDb, rankingRow } from "../../lib/services/__fixtures__/fake-rankings-db";

let fake: ReturnType<typeof createFakeRankingsDb>;

const board = (period: string) => [{ tool_id: `tool-${period}`, tool_name: `Tool ${period}`, rank: 1, score: 80 }];

/**
 * Demote the current row of the default list and make `period` current, as a committed publish does.
 * #185: /api/rankings/current serves the default list (harness), never the combined row.
 */
function writeCurrent(period: string, data: unknown = board(period)) {
  for (const row of fake.state.rankings) if (row.list === "harness") row.isCurrent = false;
  fake.state.rankings.push(rankingRow({ period, list: "harness", isCurrent: true, data, publishedAt: new Date() }));
}

function publishOk(period: string) {
  publish.impl = async () => {
    writeCurrent(period);
    return { period, algorithmVersion: "7.9", toolCount: 1, publishedAt: new Date().toISOString(), topMovers: [] };
  };
}

const cronRequest = () =>
  new Request("http://localhost/api/cron/regenerate-rankings", {
    headers: { authorization: "Bearer test-cron-secret" },
  });

async function current(): Promise<{ status: number; period: string | undefined; cacheControl: string | null }> {
  const res = await readCurrent(new Request("http://localhost/api/rankings/current")); // #185: Request required
  const body = (await res.json()) as { data?: { period?: string } };
  return { status: res.status, period: body.data?.period, cacheControl: res.headers.get("Cache-Control") };
}

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", "test-cron-secret");
  vi.stubEnv("ALERT_WEBHOOK_URL", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  nextCache.revalidatePath.mockClear();
  nextCache.revalidateTag.mockClear();
  clearCache();
  fake = createFakeRankingsDb({ rankings: [] });
  db.client = fake.client;
});

describe("/api/rankings/current after a publish (#311)", () => {
  it("returns the newly published month, not the cached previous one", async () => {
    publishOk("2026-09");
    expect((await cronPublish(cronRequest())).status).toBe(200);
    expect((await current()).period).toBe("2026-09"); // now cached

    publishOk("2026-10");
    const res = await cronPublish(cronRequest());
    expect(res.status).toBe(200);
    expect(((await res.json()) as { cache_purge?: unknown }).cache_purge).toEqual({ success: true, errors: [] });

    expect((await current()).period).toBe("2026-10");
    expect(nextCache.revalidateTag).toHaveBeenCalledWith("rankings");
  });

  it("reports a failed purge in the 200 body without failing the committed publish", async () => {
    nextCache.revalidateTag.mockImplementationOnce(() => {
      throw new Error("tag store down");
    });
    publishOk("2026-10");
    const res = await cronPublish(cronRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; cache_purge?: { success: boolean; errors: string[] } };
    expect(body.success).toBe(true);
    expect(body.cache_purge?.success).toBe(false);
    expect(body.cache_purge?.errors).toEqual(["Failed to revalidate tag rankings: tag store down"]);
  });

  it("keeps serving the cached month when the publish fails", async () => {
    publishOk("2026-09");
    await cronPublish(cronRequest());
    expect((await current()).period).toBe("2026-09");
    nextCache.revalidateTag.mockClear();

    // A failed run leaves a half-written current row behind and throws.
    publish.impl = async () => {
      writeCurrent("2026-10", []);
      throw new Error("write failed");
    };
    expect((await cronPublish(cronRequest())).status).toBe(500);

    expect((await current()).period).toBe("2026-09");
    expect(nextCache.revalidateTag).not.toHaveBeenCalled();
  });

  it("serves a cached read when no publish happened in between", async () => {
    publishOk("2026-09");
    await cronPublish(cronRequest());
    expect((await current()).period).toBe("2026-09");

    writeCurrent("2026-10"); // a row change that did not go through the publish route

    expect((await current()).period).toBe("2026-09");
  });

  it("lets no shared cache store a board or an error", async () => {
    const empty = await current();
    expect(empty.status).toBe(404);
    expect(empty.cacheControl).toBe("no-store");

    clearCache();
    publishOk("2026-09");
    await cronPublish(cronRequest());
    const ok = await current();
    expect(ok.status).toBe(200);
    expect(ok.cacheControl).toBe("no-store");
  });
});

describe("/api/rankings cache headers (#311)", () => {
  const rankingsRequest = () => new Request("http://localhost/api/rankings?list=harness");
  const stamp = new Date("2026-10-01T00:00:00Z");

  beforeEach(() => vi.stubEnv("NODE_ENV", "production"));

  it("sends no-store on a board, so the edge holds no month past a publish", async () => {
    board311.load = async () => ({
      snapshot: { period: "2026-10", algorithm_version: "7.9", published_at: stamp, created_at: stamp },
      rankings: [],
      source: "list",
      metricRowCount: 0,
    });
    const res = await readRankings(rankingsRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("sends no-store on the empty board", async () => {
    board311.load = async () => null;
    const res = await readRankings(rankingsRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("sends no-store on a 500 and a 503", async () => {
    board311.load = async () => {
      throw new Error("read failed");
    };
    const failed = await readRankings(rankingsRequest());
    expect(failed.status).toBe(500);
    expect(failed.headers.get("Cache-Control")).toBe("no-store");

    db.client = null;
    const down = await readRankings(rankingsRequest());
    expect(down.status).toBe(503);
    expect(down.headers.get("Cache-Control")).toBe("no-store");
  });
});
