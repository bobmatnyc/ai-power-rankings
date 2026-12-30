import { DrizzleQueryError } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression tests for #140 — the statements NewsRepository actually generates.
 *
 * Why: `/api/news` fetched `getPaginated(limit * 3, 0)` and then filtered and
 * sliced that pool in JavaScript, so `?limit=100&offset=300` returned an empty
 * `news` array and a `total` that was really the pool length. `/api/news/recent`
 * fetched the top 100 and applied `days` in memory, truncating any window with
 * more than 100 articles. Both are only fixed if the predicate, the ordering,
 * the bound and the offset are in the SQL, so this file asserts on the SQL.
 *
 * What: `getDb()` is replaced by a real Drizzle instance over the pg-proxy
 * driver, which needs no connection. Nothing here hand-writes a statement — the
 * repository's own query builders render through Drizzle and the fake driver
 * records what came out, so a change that stops emitting OFFSET, drops the
 * event_type predicate from the COUNT, or reverts to an in-memory filter shows
 * up as a failing assertion rather than passing on a mocked shape.
 *
 * Test: `npx vitest run lib/db/repositories/news.test.ts`. No database access,
 * no network.
 */

const { fixture } = vi.hoisted(() => {
  const state = {
    /** Every statement the fake driver was asked to run, in order. */
    statements: [] as string[],
    /** Bound parameters for each statement, index-aligned with `statements`. */
    params: [] as unknown[][],
    /** Result rows handed back, one entry per statement, in order. */
    responses: [] as unknown[][][],
    /** When set, the fake driver rejects every statement with this error (#150). */
    failWith: null as Error | null,
    /** When true, `getDb()` reports no configured database (#150). */
    noDb: false,
  };

  function reset(): void {
    state.statements = [];
    state.params = [];
    state.responses = [];
    state.failWith = null;
    state.noDb = false;
  }

  return { fixture: { state, reset } };
});

// Relative path — tsconfig excludes *.test.ts from `include`, so the "@/..."
// alias never resolves inside this file itself (see
// lib/services/automated-ingestion.create-run.test.ts for the full note).
vi.mock("../connection", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");

  const builder = drizzle(async (statement: string, params: unknown[]) => {
    fixture.state.statements.push(statement);
    fixture.state.params.push(params);
    if (fixture.state.failWith) throw fixture.state.failWith;
    return { rows: fixture.state.responses.shift() ?? [] };
  });

  return { getDb: () => (fixture.state.noDb ? null : builder) };
});

import { NEWS_EVENT_TYPES } from "../news-event-type";
import { NewsRepository } from "./news";

/** The count query answers with this many rows unless a test says otherwise. */
function countRows(total: number): unknown[][] {
  return [[String(total)]];
}

// #386: drizzle-orm 0.45 wraps a driver failure in `DrizzleQueryError` and
// carries the original driver error on `.cause`; before 0.45 the driver error
// propagated unwrapped, so these reads used to reject with the bare
// "connection reset" message. The contract a caller relies on is unchanged —
// the read still throws — but the surfaced error is now the wrapper, so the
// underlying message has to be read off `.cause`.
async function expectDriverFailure(run: () => Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DrizzleQueryError);
  const cause = (caught as DrizzleQueryError).cause;
  expect(cause).toBeInstanceOf(Error);
  expect((cause as Error).message).toContain("connection reset");
}

describe("NewsRepository.getPaginatedFiltered (#140)", () => {
  beforeEach(() => {
    fixture.reset();
  });

  it("puts the caller's limit and offset in the statement, not a tripled pool at offset 0", async () => {
    fixture.state.responses = [[], countRows(742)];

    await new NewsRepository().getPaginatedFiltered({ limit: 100, offset: 300 });

    const [page] = fixture.state.statements;
    expect(page).toBeDefined();
    expect(page.toLowerCase()).toContain("limit");
    expect(page.toLowerCase()).toContain("offset");
    // The old shape asked for limit * 3 rows starting at 0 and sliced afterwards.
    expect(fixture.state.params[0]).toContain(100);
    expect(fixture.state.params[0]).toContain(300);
    expect(fixture.state.params[0]).not.toContain(300 * 0);
  });

  it("reports total from COUNT(*) rather than the number of rows fetched", async () => {
    fixture.state.responses = [[], countRows(742)];

    const result = await new NewsRepository().getPaginatedFiltered({ limit: 100, offset: 300 });

    const countStatement = fixture.state.statements[1];
    expect(countStatement).toBeDefined();
    expect(countStatement.toLowerCase()).toContain("count(");
    // Zero rows came back on this page; total must still be the counted set.
    expect(result.total).toBe(742);
    expect(result.articles).toHaveLength(0);
  });

  it("orders by published_date with a tiebreak so a row cannot repeat across pages", async () => {
    fixture.state.responses = [[], countRows(0)];

    await new NewsRepository().getPaginatedFiltered({ limit: 20, offset: 0 });

    const [page] = fixture.state.statements;
    expect(page.toLowerCase()).toMatch(
      // #590: created_at stands in for a null published_date, which Postgres would sort first.
      /order by\s+coalesce\("?articles"?\."?published_date"?, "?articles"?\."?created_at"?\)\s+desc/
    );
    expect(page.toLowerCase()).toContain('"id" desc');
  });

  it("filters event_type inside the query, in both the page and the count", async () => {
    fixture.state.responses = [[], countRows(12)];

    await new NewsRepository().getPaginatedFiltered({
      limit: 20,
      offset: 40,
      eventType: "milestone",
    });

    const [page, count] = fixture.state.statements;
    for (const statement of [page, count]) {
      expect(statement.toLowerCase()).toContain("array_to_string");
      expect(statement.toLowerCase()).toContain("like any");
      // The classification cascade itself, not a stored column.
      for (const eventType of NEWS_EVENT_TYPES) {
        expect(statement).toContain(`'${eventType}'`);
      }
    }
    // Page and count are filtered on the same value, so total describes the page's set.
    expect(fixture.state.params[0]).toContain("milestone");
    expect(fixture.state.params[1]).toContain("milestone");
    // A keyword from the ladder reaches the statement as a LIKE pattern.
    expect(fixture.state.params[0]).toContain("%funding%");
  });

  it("omits the event_type predicate entirely when no filter was asked for", async () => {
    fixture.state.responses = [[], countRows(3)];

    await new NewsRepository().getPaginatedFiltered({ limit: 20, offset: 0 });

    const count = fixture.state.statements[1];
    expect(count.toLowerCase()).toContain("count(");
    expect(count.toLowerCase()).not.toContain("like any");
    expect(count.toLowerCase()).toContain("status");
  });

  it("reports hasMore false past the end of the counted set", async () => {
    // Offset past `total`: the page is legitimately empty and nothing follows it.
    fixture.state.responses = [[], countRows(250)];

    const result = await new NewsRepository().getPaginatedFiltered({ limit: 100, offset: 300 });

    expect(result.total).toBe(250);
    expect(result.hasMore).toBe(false);
  });
});

describe("NewsRepository.countFiltered (#140)", () => {
  beforeEach(() => {
    fixture.reset();
  });

  it("issues a COUNT(*) over active articles", async () => {
    fixture.state.responses = [countRows(88)];

    const total = await new NewsRepository().countFiltered();

    expect(total).toBe(88);
    expect(fixture.state.statements).toHaveLength(1);
    expect(fixture.state.statements[0].toLowerCase()).toContain("count(");
    expect(fixture.state.statements[0].toLowerCase()).not.toContain("limit");
  });
});

describe("NewsRepository.getRecentWithin (#140)", () => {
  beforeEach(() => {
    fixture.reset();
  });

  it("bounds the window and the page in SQL, over published_date falling back to created_at", async () => {
    fixture.state.responses = [[]];

    await new NewsRepository().getRecentWithin({ days: 14, limit: 50 });

    expect(fixture.state.statements).toHaveLength(1);
    const [statement] = fixture.state.statements;
    const lower = statement.toLowerCase();

    // The days lower bound, expressed against the same coalesce the route used
    // to sort by in memory.
    expect(lower).toContain("coalesce");
    expect(lower).toContain("published_date");
    expect(lower).toContain("created_at");
    expect(lower).toContain("make_interval");
    expect(lower).toContain("now()");
    // Newest first, bounded — not "fetch 100 and filter".
    expect(lower).toContain("desc");
    expect(lower).toContain("limit");

    expect(fixture.state.params[0]).toContain(14);
    expect(fixture.state.params[0]).toContain(50);
    // The old implementation always asked for exactly 100 rows.
    expect(fixture.state.params[0]).not.toContain(100);
  });
});

describe("NewsRepository.getPageFiltered (#150)", () => {
  beforeEach(() => {
    fixture.reset();
  });

  it("throws DrizzleQueryError wrapping the driver failure, and so does every read /api/news* composes from it", async () => {
    // The RSS feed reads through getPageFiltered so a failed read becomes a 5xx,
    // not an empty feed. #152: getPaginatedFiltered, countFiltered and
    // getRecentWithin used to swallow the same failure into an empty result,
    // which /api/news and /api/news/recent served as a 200.
    // #386: drizzle 0.45 surfaces the failure as DrizzleQueryError, so the
    // "connection reset" the driver raised now lives on `.cause`.
    fixture.state.failWith = new Error("connection reset");

    await expectDriverFailure(() => new NewsRepository().getPageFiltered({ limit: 50 }));
    await expectDriverFailure(() => new NewsRepository().getPaginatedFiltered({ limit: 50 }));
    await expectDriverFailure(() => new NewsRepository().countFiltered());
    await expectDriverFailure(() => new NewsRepository().getRecentWithin({ days: 14, limit: 50 }));
  });

  it("throws when no database is configured instead of returning an empty page", async () => {
    fixture.state.noDb = true;

    await expect(new NewsRepository().getPageFiltered({ limit: 50 })).rejects.toThrow(
      "Database connection unavailable"
    );
    // #152: the count and the recent-window read no longer answer 0 / [] here.
    await expect(new NewsRepository().countFiltered()).rejects.toThrow(
      "Database connection unavailable"
    );
    await expect(
      new NewsRepository().getRecentWithin({ days: 14, limit: 50 })
    ).rejects.toThrow("Database connection unavailable");
    expect(fixture.state.statements).toHaveLength(0);
  });

  it("runs the same newest-first page query getPaginatedFiltered does, without a count", async () => {
    fixture.state.responses = [[]];

    await new NewsRepository().getPageFiltered({ limit: 50, offset: 0 });

    expect(fixture.state.statements).toHaveLength(1);
    const [page] = fixture.state.statements;
    expect(page.toLowerCase()).toMatch(
      // #590: created_at stands in for a null published_date, which Postgres would sort first.
      /order by\s+coalesce\("?articles"?\."?published_date"?, "?articles"?\."?created_at"?\)\s+desc/
    );
    expect(page.toLowerCase()).toContain('"id" desc');
    expect(page.toLowerCase()).not.toContain("count(");
    expect(fixture.state.params[0]).toContain(50);
  });
});

describe("NewsRepository.getPublishedSlugs (#162)", () => {
  beforeEach(() => {
    fixture.reset();
  });

  it("throws when the read fails or no database is configured, where getAll returns []", async () => {
    // The sitemap reads through getPublishedSlugs so a failed read becomes a 503,
    // not a cached sitemap without articles.
    // #386: drizzle 0.45 wraps the driver failure in DrizzleQueryError (.cause).
    fixture.state.failWith = new Error("connection reset");
    await expectDriverFailure(() => new NewsRepository().getPublishedSlugs());
    await expect(new NewsRepository().getAll()).resolves.toEqual([]);

    fixture.reset();
    fixture.state.noDb = true;
    await expect(new NewsRepository().getPublishedSlugs()).rejects.toThrow(
      "Database connection unavailable"
    );
    expect(fixture.state.statements).toHaveLength(0);
  });

  it("reads only active slugs and dates, dating an article by published_date, else created_at", async () => {
    // #237: the columns are timestamptz, so the driver sends text with an offset.
    fixture.state.responses = [
      [
        ["big-launch", "2026-09-20 08:30:00+00", "2026-09-19 00:00:00+00"],
        ["undated", null, "2026-08-01 00:00:00+00"],
      ],
    ];

    const rows = await new NewsRepository().getPublishedSlugs();

    expect(rows).toEqual([
      { slug: "big-launch", publishedAt: new Date("2026-09-20T08:30:00.000Z") },
      { slug: "undated", publishedAt: new Date("2026-08-01T00:00:00.000Z") },
    ]);
    const [statement] = fixture.state.statements;
    const select = statement.toLowerCase().split(" from ")[0];
    expect(select).not.toContain('"content"');
    expect(statement.toLowerCase()).toMatch(/"?status"?\s*=\s*\$1/);
    expect(fixture.state.params[0]).toEqual(["active"]);
  });
});
