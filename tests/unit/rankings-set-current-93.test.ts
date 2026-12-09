import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `setAsCurrent()` with an id that no longer exists (#93).
 *
 * Why: #93 — a rebuild gives a draft row a new id, and `setAsCurrent()`
 *   demoted every row and promoted by id without checking that a row was
 *   promoted, so a stale id left no current row. The admin set-current route
 *   this file also covered was removed with the site admin (ar-Tfi).
 * What: over an in-memory Drizzle stand-in with a current row, a stale id makes
 *   `setAsCurrent()` throw and roll back the demotion; an existing id promotes.
 * Test: `npx vitest run tests/unit/rankings-set-current-93.test.ts`.
 */

const db = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("../../lib/db/connection", () => ({ getDb: () => db.client }));

import { RankingsRepository } from "../../lib/db/repositories/rankings.repository";
import { createFakeRankingsDb, rankingRow } from "../../lib/services/__fixtures__/fake-rankings-db";

let fake: ReturnType<typeof createFakeRankingsDb>;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake = createFakeRankingsDb({
    rankings: [
      rankingRow({ period: "2026-07", isCurrent: true, id: "current-row" }),
      rankingRow({ period: "2026-08", isCurrent: false, id: "draft-row-v2" }),
    ],
  });
  db.client = fake.client;
});

const currentPeriods = () => fake.state.rankings.filter((r) => r.isCurrent).map((r) => r.period);

describe("setAsCurrent with a stale id (#93)", () => {
  it("throws and leaves the previous current row current", async () => {
    await expect(new RankingsRepository().setAsCurrent("draft-row-v1")).rejects.toThrow(/not found/);
    expect(currentPeriods()).toEqual(["2026-07"]);
  });

  it("still promotes an existing id", async () => {
    await expect(new RankingsRepository().setAsCurrent("draft-row-v2")).resolves.toBe(true);
    expect(currentPeriods()).toEqual(["2026-08"]);
  });
});
