import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

/**
 * Why: #516 — `checkDuplicates` gained a second read that matches recent rows by URL identity.
 * An archived article must stay out (it was removed on purpose), and a failed second read must
 * not lose the exact check.
 * What: Runs `checkDuplicates` against a fake getDb() that tells its two reads apart by their
 * WHERE clause and honours a `status` filter if one is ever added, so an archived row stops
 * matching here the day the query excludes it. Any write throws.
 * Test: `npx vitest run tests/unit/check-duplicates-identity-516.test.ts`.
 */

interface Row {
  sourceUrl: string;
  status: "active" | "archived";
}

const db = vi.hoisted(() => ({
  rows: [] as Array<{ sourceUrl: string; status: string }>,
  failRecentRead: false,
  reads: [] as string[],
  writes: 0,
}));

vi.mock("../../lib/db/connection", () => {
  const write = () => {
    db.writes++;
    throw new Error("checkDuplicates must not write");
  };
  return {
    getDb: () => ({
      insert: write,
      update: write,
      delete: write,
      execute: write,
      select: () => ({
        from: () => ({
          where: async (condition: unknown) => {
            const { sql, params } = new PgDialect().sqlToQuery(condition as SQL);
            const visible = db.rows.filter((row) => row.status !== "archived" || !sql.includes('"status"'));
            if (sql.includes('"ingested_at"')) {
              db.reads.push("recent");
              if (db.failRecentRead) throw new Error("recent rows read failed");
              return visible;
            }
            db.reads.push("exact");
            return visible.filter((row) => params.includes(row.sourceUrl) || params.includes(row.sourceUrl.toLowerCase()));
          },
        }),
      }),
    }),
  };
});

import { loggers } from "../../lib/logger";
import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";

const STORED = "https://openai.com/index/introducing-the-codex-app";
const VARIANT = "https://openai.com/de-DE/index/introducing-the-codex-app?src=release";
const OTHER = "https://openai.com/index/another-coding-agent-post";

const store = (...rows: Row[]) => db.rows.push(...rows);
const check = async (...urls: string[]) => [...(await new AutomatedIngestionService().checkDuplicates(urls))];

describe("checkDuplicates by URL identity (#516)", () => {
  beforeEach(() => {
    db.rows.length = 0;
    db.reads.length = 0;
    db.failRecentRead = false;
    db.writes = 0;
    vi.restoreAllMocks();
  });

  it("reports a candidate only its identity matches, and not an unrelated one", async () => {
    store({ sourceUrl: STORED, status: "active" });

    expect(await check(VARIANT, OTHER)).toEqual([VARIANT]);
    expect(db.reads).toEqual(["exact", "recent"]);
  });

  it.each([
    ["its own URL", STORED],
    ["another spelling of its URL", VARIANT],
  ])("an archived row blocks re-ingestion under %s, and no row is changed", async (_label, url) => {
    const archived: Row = { sourceUrl: STORED, status: "archived" };
    store(archived);

    expect(await check(url)).toEqual([url]);
    expect(db.writes).toBe(0);
    expect(db.rows).toEqual([{ sourceUrl: STORED, status: "archived" }]);
  });

  // Fail open: the exact result stands, the identity match is lost, and a warning says so.
  it("keeps the exact check and warns when the recent-rows read throws", async () => {
    const warn = vi.spyOn(loggers.api, "warn").mockImplementation(() => undefined);
    store({ sourceUrl: STORED, status: "active" });
    db.failRecentRead = true;

    expect(await check(STORED, VARIANT)).toEqual([STORED]);
    expect(db.reads).toEqual(["exact", "recent"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("exact duplicate check only"), {
      error: "recent rows read failed",
    });
  });
});
