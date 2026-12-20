import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

/**
 * Duplicate at insert, and the URL variant that reached it (#476).
 *
 * Why: the 2026-11-30 11:32Z manual run failed (HTTP 500, run row `failed`, 0
 * ingested) on one candidate: `https://techcrunch.com/2026/11/23/<slug>/`, ingested
 * by the 06:00Z run. The insert path stores `canonicalizeUrl(url)` (no trailing
 * slash) and refuses by raw OR canonical form; the pre-score dedupe compared the raw
 * URL only, so the trailing-slash form was scored again and then threw at insert.
 * What: (1) canonicalizeUrl and checkDuplicates match the insert path's condition;
 * (2) the pipeline skips the variant before scoring; (3) a DuplicateSourceUrlError at
 * insert is a `skipped_duplicate` outcome and the run completes; (4) every other
 * insert error, including a plain Error carrying the same message text, still
 * fails the run. A fake getDb() records every WHERE clause; no network, no database.
 * Test: `npx vitest run tests/unit/ingestion-dup-insert-476.test.ts`.
 */

const RUN_ID = "run-476-dup";

const db = vi.hoisted(() => ({
  storedSourceUrls: [] as string[],
  whereArgs: [] as unknown[],
  row: {} as Record<string, unknown>,
}));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: RUN_ID }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            Object.assign(db.row, data);
            return [{ id: RUN_ID, ...db.row }];
          },
        }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: (condition: unknown) => {
          db.whereArgs.push(condition);
          // Only checkDuplicates selects `sourceUrl` alone.
          const isDuplicateRead = !!fields && Object.keys(fields).join() === "sourceUrl";
          return {
            orderBy: () => Promise.resolve([]),
            limit: () => Promise.resolve([{ status: db.row["status"] ?? "running" }]),
            then: (resolve: (value: unknown[]) => void) =>
              resolve(isDuplicateRead ? db.storedSourceUrls.map((sourceUrl) => ({ sourceUrl })) : []),
          };
        },
      }),
    }),
  }),
}));

import { AutomatedIngestionService, type CandidateOutcome } from "../../lib/services/automated-ingestion.service";
import {
  canonicalizeUrl,
  DuplicateSourceUrlError,
} from "../../lib/db/repositories/articles/source-url";
import { RUN_COUNTS_OUTCOME } from "../../lib/services/run-counts-outcome";

const STORED = "https://techcrunch.com/2026/11/23/agent-ships-release";
const VARIANT = `${STORED}/`;
const OTHER = "https://www.businessinsider.com/coding-agents-2026-11";
const DUPLICATE_TEXT = `Article with source URL "${VARIANT}" already exists (ID: a1). Duplicate prevention enforced.`;

function candidate(url: string, title: string) {
  return {
    title,
    url,
    description: "Discovery fixture.",
    source: new URL(url).hostname,
    publishedDate: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    // Long enough that no extraction or teaser fetch runs.
    content: "A vendor shipped a coding agent release with background tasks and review. ".repeat(12),
    score: 0.9,
    discoveredVia: "window" as const,
  };
}

function newService(results: ReturnType<typeof candidate>[], ingestArticle: ReturnType<typeof vi.fn>) {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  const batchAssess = vi.fn().mockResolvedValue([]);
  internal._tavilySearchService = { isConfigured: () => true, searchAINews: vi.fn().mockResolvedValue(results) };
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  internal._articleQualityService = { batchAssess };
  internal._articleIngestionService = { ingestArticle };
  return { service, batchAssess };
}

function persistedCandidates(): CandidateOutcome[] {
  return ((db.row["candidateOutcomes"] as CandidateOutcome[] | undefined) ?? []).filter(
    (entry) => (entry.outcome as string) !== RUN_COUNTS_OUTCOME
  );
}

beforeEach(() => {
  db.storedSourceUrls.length = 0;
  db.whereArgs.length = 0;
  for (const key of Object.keys(db.row)) delete db.row[key];
});

describe("canonicalizeUrl (#476)", () => {
  it.each([
    [VARIANT, STORED],
    [`${STORED}?utm_source=x&utm_medium=y`, STORED],
    ["https://TechCrunch.com/2026/11/23/Agent-Ships-Release/", STORED],
    [`${STORED}?b=2&a=1`, `${STORED}?a=1&b=2`],
  ])("maps %s to %s", (input, expected) => {
    expect(canonicalizeUrl(input)).toBe(expected);
  });
});

describe("checkDuplicates matches the insert path's condition (#476)", () => {
  it("reports the trailing-slash variant of a stored canonical URL, and only it", async () => {
    db.storedSourceUrls.push(STORED);
    const service = new AutomatedIngestionService();

    const found = await service.checkDuplicates([VARIANT, OTHER]);

    expect([...found]).toEqual([VARIANT]);
  });

  it("asks the database for the canonical form as well as the raw URL", async () => {
    const service = new AutomatedIngestionService();

    await service.checkDuplicates([VARIANT]);

    const query = new PgDialect().sqlToQuery(db.whereArgs[0] as SQL);
    expect(query.sql).toMatch(/lower\("articles"\."source_url"\) in/);
    expect(query.params).toEqual(expect.arrayContaining([VARIANT, STORED]));
  });
});

describe("daily pipeline - duplicate source URL (#476)", () => {
  it("skips the trailing-slash variant before scoring or ingest", async () => {
    db.storedSourceUrls.push(STORED);
    const ingestArticle = vi.fn();
    const { service, batchAssess } = newService([candidate(VARIANT, "Coding agent ships release")], ingestArticle);

    const result = await service.runDailyDiscovery({ maxArticles: 5 });

    expect(result.status).toBe("completed");
    expect(batchAssess).not.toHaveBeenCalled();
    expect(ingestArticle).not.toHaveBeenCalled();
    expect(persistedCandidates().map((o) => [o.url, o.outcome])).toEqual([[VARIANT, "skipped_duplicate"]]);
  });

  it("records a DuplicateSourceUrlError at insert as skipped_duplicate and completes the run", async () => {
    const ingestArticle = vi.fn(async (input: { input: string }) => {
      if (input.input === VARIANT) throw new DuplicateSourceUrlError(VARIANT, "a1");
      return { id: "article-2", rankingChangesApplied: 0 };
    });
    const { service } = newService(
      [candidate(VARIANT, "Coding agent ships release"), candidate(OTHER, "Code editors compete on latency")],
      ingestArticle
    );

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.status).toBe("completed");
    expect(result.errors).toEqual([]);
    expect(result.articlesIngested).toBe(1);
    expect(db.row["status"]).toBe("completed");
    const byUrl = new Map(persistedCandidates().map((o) => [o.url, o.outcome]));
    expect(byUrl.get(VARIANT)).toBe("skipped_duplicate");
    expect(byUrl.get(OTHER)).toBe("ingested");
  });

  it("completes a zero-yield run whose only insert error is the duplicate", async () => {
    const ingestArticle = vi.fn().mockRejectedValue(new DuplicateSourceUrlError(VARIANT, "a1"));
    const { service } = newService([candidate(VARIANT, "Coding agent ships release")], ingestArticle);

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.status).toBe("completed");
    expect(result.errors).toEqual([]);
    expect(db.row["status"]).toBe("completed");
    expect(persistedCandidates().map((o) => o.outcome)).toEqual(["skipped_duplicate"]);
  });

  // The downgrade must not fail open: a non-duplicate error keeps failing the run.
  it.each([
    ["an unrelated insert error", new Error("insert exploded")],
    ["a plain Error carrying the duplicate message text", new Error(DUPLICATE_TEXT)],
  ])("still fails the run on %s", async (_label, error) => {
    const ingestArticle = vi.fn().mockRejectedValue(error);
    const { service } = newService([candidate(VARIANT, "Coding agent ships release")], ingestArticle);

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.status).toBe("failed");
    expect(result.errors).toEqual([`Failed to ingest ${VARIANT}: ${error.message}`]);
    expect(db.row["status"]).toBe("failed");
    const outcomes = persistedCandidates();
    expect(outcomes.map((o) => o.outcome)).toEqual(["ingest_failed"]);
    expect(outcomes[0].reason).toBe(error.message.substring(0, 120));
  });
});
