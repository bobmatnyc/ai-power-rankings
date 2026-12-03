/**
 * #524: a board read joins every snapshot entry to its tool in one query, on PGlite.
 *
 * Why: a cache-MISS render of `/en` ran one `findById` (and on a miss, a `data.id` and a
 *   slug lookup) per entry, so the render paid N+1 round trips to Neon. The board must be
 *   read with one tools query and must not change: same rows, same order, and an entry
 *   whose tool is gone is still dropped.
 * What: the real ToolsRepository over a PGlite `tools` table, the real
 *   `loadCurrentRankings()` with the rankings repository stubbed to one harness snapshot.
 *   The snapshot holds every lookup shape: a column UUID, an upper-case column UUID, a
 *   legacy `data.id`, a UUID-shaped `data.id`, a slug only, a dead UUID with a live slug,
 *   and an entry with no tool. Queries are counted on the PGlite client; the snapshot read
 *   counts as one query.
 * Test: `npx vitest run tests/unit/rankings-batched-tools-524.test.ts`. No server, no network.
 */

import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkedDb } from "./fixtures/tool-links-183-fixture";

const { getDb, holder, snapshotReads } = vi.hoisted(() => {
  const holder = { db: null as unknown, data: [] as unknown[] };
  return { getDb: vi.fn(() => holder.db), holder, snapshotReads: { count: 0 } };
});
vi.mock("../../lib/db/connection", () => ({ getDb }));
vi.mock("../../lib/db/repositories/rankings.repository", () => ({
  rankingsRepository: {
    getCurrentRankings: async (list: string) => {
      snapshotReads.count += 1;
      return list === "harness"
        ? {
            id: "harness-2026-12",
            period: "2026-12",
            list: "harness",
            algorithm_version: "8.1",
            is_current: true,
            published_at: new Date("2026-12-01T00:00:00Z"),
            created_at: new Date("2026-12-01T00:00:00Z"),
            updated_at: new Date("2026-12-01T00:00:00Z"),
            data: holder.data,
          }
        : null;
    },
  },
}));

import { ToolsRepository } from "../../lib/db/repositories/tools.repository";
import { loadCurrentRankings } from "../../lib/rankings/current-rankings";

vi.setConfig({ testTimeout: 60_000 });

const SLUGS = ["col", "legacy", "slug-only", "fallback", "upper", "uuid-data"];

let pg: PGlite;
let toolQueries: number;
let uuidDataId: string;

beforeEach(async () => {
  let db: unknown;
  ({ pg, db } = await linkedDb(SLUGS.map((slug) => ({ slug, name: `Tool ${slug}`, kind: "harness" as const }))));
  uuidDataId = randomUUID();
  await pg.query(`UPDATE public."tools" SET data = $1 WHERE slug = 'legacy'`, [{ id: "legacy-id" }]);
  await pg.query(`UPDATE public."tools" SET data = $1 WHERE slug = 'uuid-data'`, [{ id: uuidDataId }]);
  const ids = Object.fromEntries(
    (await pg.query<{ slug: string; id: string }>(`SELECT slug, id FROM public."tools"`)).rows.map((r) => [r.slug, r.id])
  );
  // Snapshot order is not rank order, so the read must sort.
  holder.data = [
    { tool_id: "gone-id", tool_slug: "gone-slug", rank: 7, score: 10 },
    { tool_id: ids["upper"]!.toUpperCase(), rank: 5, score: 50 },
    { tool_slug: "slug-only", rank: 3, score: 70 },
    { tool_id: ids["col"], rank: 1, score: 90 },
    { tool_id: randomUUID(), tool_slug: "fallback", rank: 4, score: 60 },
    { tool_id: "legacy-id", rank: 2, score: 80 },
    { tool_id: uuidDataId, rank: 6, score: 40 },
  ];
  holder.db = db;
  snapshotReads.count = 0;
  toolQueries = 0;
  const query = pg.query.bind(pg);
  vi.spyOn(pg, "query").mockImplementation(((...args: Parameters<PGlite["query"]>) => {
    toolQueries += 1;
    return query(...args);
  }) as PGlite["query"]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await pg.close();
});

/** The per-entry join the board used before #524: `findById`, then `findBySlug`. */
async function perEntryLookup(this: ToolsRepository, refs: Array<{ toolId?: unknown; toolSlug?: unknown }>) {
  return Promise.all(
    refs.map(async (ref) => {
      let tool = ref.toolId ? await this.findById(ref.toolId as string) : null;
      if (!tool && ref.toolSlug) tool = await this.findBySlug(ref.toolSlug as string);
      return tool;
    })
  );
}

describe("#524 the board joins its entries with one tools query", () => {
  it("a MISS read issues the snapshot read plus exactly one tools query", async () => {
    const board = await loadCurrentRankings("harness");
    expect(board?.rankings.length).toBe(6);
    console.info(`#524 queries per MISS read: snapshot=${snapshotReads.count} tools=${toolQueries}`);
    expect(snapshotReads.count + toolQueries).toBe(2);
  });

  it("keeps rank order and drops the entry whose tool is gone", async () => {
    const board = await loadCurrentRankings("harness");
    expect(board!.rankings.map((r) => [r.rank, r.tool.slug])).toEqual([
      [1, "col"],
      [2, "legacy"],
      [3, "slug-only"],
      [4, "fallback"],
      [5, "upper"],
      [6, "uuid-data"],
    ]);
  });

  it("gives the same board as the per-entry lookup on the same fixture", async () => {
    const batched = await loadCurrentRankings("harness");
    const batchedQueries = toolQueries;
    toolQueries = 0;
    const spy = vi.spyOn(ToolsRepository.prototype, "findForRankingEntries").mockImplementation(perEntryLookup);
    const perEntry = await loadCurrentRankings("harness");
    expect(spy).toHaveBeenCalledTimes(1);
    console.info(`#524 tools queries: per-entry=${toolQueries} batched=${batchedQueries}`);
    expect(toolQueries).toBeGreaterThan(batchedQueries);
    expect(batched).toEqual(perEntry);
  });

  it("answers one result per ref, in ref order, null for a missing tool", async () => {
    const repo = new ToolsRepository();
    const found = await repo.findForRankingEntries([
      { toolId: "gone-id", toolSlug: "gone-slug" },
      { toolSlug: "legacy" },
      { toolId: "legacy-id", toolSlug: "col" },
      {},
    ]);
    expect(found.map((t) => t?.slug ?? null)).toEqual([null, "legacy", "legacy", null]);
    expect(toolQueries).toBe(1);
  });

  it("issues no query when no entry names a tool", async () => {
    expect(await new ToolsRepository().findForRankingEntries([{}, {}])).toEqual([null, null]);
    expect(toolQueries).toBe(0);
  });
});
