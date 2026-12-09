import { describe, expect, it } from "vitest";
import { getTableName } from "drizzle-orm";
import { snapshotRows } from "../../lib/rankings/snapshot-rows";

/**
 * Rankings readers handle bare-array snapshot rows (#256).
 *
 * Why: the cron writer stores `rankings.data` as a bare array; older rows
 *   store `{ rankings: [...] }`. Readers that read `data.rankings` reported 0
 *   rows for bare rows. The admin readers and writers this file also covered
 *   were removed with the site admin (ar-Tfi).
 * What: `snapshotRows()` reads both shapes and the legacy `{ data: [...] }`
 *   one, and reads null, empty and malformed data as no rows; the article
 *   ingestion rankings read returns the tools of a current bare row.
 * Test: `npx vitest run tests/unit/rankings-bare-array-256.test.ts`.
 */

// The cron's RankingEntry shape: `rank` and `score`.
const ROWS = [
  { tool_id: "tool-a", tool_name: "A", rank: 1, score: 9.1 },
  { tool_id: "tool-b", tool_name: "B", rank: 2, score: 8.4 },
];

describe("snapshotRows reads every stored shape (#256)", () => {
  it.each<[string, unknown]>([
    ["a bare array", ROWS],
    ["{ rankings }", { rankings: ROWS, metadata: { note: "old" } }],
    ["legacy { data }", { data: ROWS }],
  ])("returns the rows of %s", (_label, data) => {
    expect(snapshotRows(data)).toEqual(ROWS);
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["{}", {}],
    ["a string", "oops"],
    ["a non-array rankings", { rankings: "oops" }],
    ["non-object entries", [null, 3, "x"]],
  ])("reads %s as no rows, with no throw", (_label, data) => {
    expect(snapshotRows(data)).toEqual([]);
  });
});

describe("article ingestion reads the current bare row's rankings (#256)", () => {
  it("ArticleDatabaseService.getCurrentRankings returns the bare row's tools", async () => {
    // A stand-in for the two reads it makes: the current ranking row, then tool names.
    const client = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            const isTools = getTableName(table as never) === "tools";
            const rows = isTools
              ? [{ id: "tool-a", name: "Tool A" }, { id: "tool-b", name: "Tool B" }]
              : // #185: the reader now reads the current per-list boards; this one is the harness list's.
                [{ data: ROWS, isCurrent: true, list: "harness" }];
            return Object.assign(Promise.resolve(rows), { limit: async () => rows });
          },
        }),
      }),
    };
    const { ArticleDatabaseService } = await import("../../lib/services/article-db-service");
    // The constructor builds AI clients that need API keys; the method reads only `this.db`.
    const getCurrentRankings = (ArticleDatabaseService.prototype as unknown as {
      getCurrentRankings(this: { db: unknown }): Promise<Array<{ tool_id: string; tool_name: string; score: number }>>;
    }).getCurrentRankings;

    const rankings = await getCurrentRankings.call({ db: client });
    expect(rankings.map((r) => [r.tool_id, r.tool_name, r.score])).toEqual([
      ["tool-a", "Tool A", 9.1],
      ["tool-b", "Tool B", 8.4],
    ]);
  });
});
