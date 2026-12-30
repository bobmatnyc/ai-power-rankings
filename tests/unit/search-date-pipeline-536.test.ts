import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #536 — three 2025 OpenAI posts went live dated 2026-12-02 (dateSource
 * "search") because the insert path trusted the search provider's date.
 * What: Runs the automated pipeline with an `ingestArticle` stub that calls the
 * real resolver with the metadata the pipeline passes, as ArticleDatabaseService
 * does before insert. Asserts a refuted search date is a `skipped_stale` outcome
 * on the recency pass (which skips the freshness gate), an unconfirmed one is
 * `skipped_unverified_date` with its own run count, and a failed date read is
 * never inserted. A fake getDb() stands in for the run table; no network, no DB.
 * Test: `npx vitest run tests/unit/search-date-pipeline-536.test.ts`.
 */

const RUN_ID = "run-536";

const db = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));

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
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: db.row["status"] ?? "running" }]),
          then: (resolve: (value: unknown[]) => void) => resolve([]),
        }),
      }),
    }),
  }),
}));

import {
  AutomatedIngestionService,
  type CandidateOutcome,
} from "../../lib/services/automated-ingestion.service";
import { resolveEffectivePublishedDate } from "../../lib/services/published-date-resolver";
import { RUN_COUNTS_OUTCOME } from "../../lib/services/run-counts-outcome";
import { RUN_SUMMARY_MSG } from "../../lib/services/ingestion-run-summary";
import { loggers } from "../../lib/logger";

const URL_GPT5 = "https://openai.com/index/introducing-gpt-5-for-developers/";
const HOUR_MS = 60 * 60 * 1000;

function candidate(discoveredVia: "recency" | "window", searchAgeDays = 7) {
  return {
    title: "Introducing GPT-5 for developers",
    url: URL_GPT5,
    description: "Discovery fixture.",
    source: "openai.com",
    // A fresh search-provider date, as Tavily reported for the 2026-12-09 run.
    publishedDate: new Date(Date.now() - searchAgeDays * 24 * HOUR_MS).toISOString(),
    content: "GPT-5 is our best model yet for coding and agentic tasks in the API. ".repeat(12),
    score: 0.9,
    discoveredVia,
  };
}

type IngestInput = {
  metadata: { publishedDate?: string; discoveredVia?: "recency" | "window"; discoveredAt?: string; windowDays?: number };
};

/** An ingestArticle stub that resolves the date as the insert path does, then "inserts". */
function ingestWithArticleDate(articleDate: string | undefined) {
  return vi.fn(async (input: IngestInput) => {
    const resolved = resolveEffectivePublishedDate({
      articleDate,
      articleDateOnPage: articleDate !== undefined, // #588: the fixture page states the LLM date
      searchDate: input.metadata.publishedDate,
      discoveredVia: input.metadata.discoveredVia,
      discoveredAt: input.metadata.discoveredAt,
      windowDays: input.metadata.windowDays,
    });
    return { id: "article-536", publishedDate: resolved.date, publishedDateSource: resolved.source };
  });
}

function newService(
  discoveredVia: "recency" | "window",
  ingestArticle: ReturnType<typeof vi.fn>,
  searchAgeDays = 7
) {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = {
    isConfigured: () => true,
    searchAINews: vi.fn().mockResolvedValue([candidate(discoveredVia, searchAgeDays)]),
  };
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  internal._articleQualityService = { batchAssess: vi.fn().mockResolvedValue([]) };
  internal._articleIngestionService = { ingestArticle };
  return service;
}

function outcomes(): CandidateOutcome[] {
  return ((db.row["candidateOutcomes"] as CandidateOutcome[] | undefined) ?? []).filter(
    (entry) => (entry.outcome as string) !== RUN_COUNTS_OUTCOME
  );
}

let warn: ReturnType<typeof vi.spyOn>;

/** The counts the run's "[AutomatedIngestion] Run summary" WARN line carried. */
function runSummary(): Record<string, number> {
  return warn.mock.calls.find((call) => call[0] === RUN_SUMMARY_MSG)?.[1] as Record<string, number>;
}

beforeEach(() => {
  for (const key of Object.keys(db.row)) delete db.row[key];
  vi.restoreAllMocks();
  warn = vi.spyOn(loggers.api, "warn");
});

describe("automated ingestion - search date verification (#536)", () => {
  it("skips a recency candidate as stale when its article date is from 2025", async () => {
    const service = newService("recency", ingestWithArticleDate("2025-08-07"));

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.articlesIngested).toBe(0);
    expect(result.articlesSkippedStale).toBe(1);
    expect(outcomes().map((o) => o.outcome)).toEqual(["skipped_stale"]);
    expect(runSummary().stale).toBe(1);
    expect(result.errors).toEqual([]);
  });

  // A stale recency candidate must not be inserted on the run's discovery time.
  it("skips a recency candidate as stale when its search and article dates are both stale", async () => {
    const service = newService("recency", ingestWithArticleDate("2025-08-07"), 30);

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.articlesIngested).toBe(0);
    expect(result.articlesSkippedStale).toBe(1);
    expect(outcomes().map((o) => o.outcome)).toEqual(["skipped_stale"]);
    expect(runSummary().stale).toBe(1);
    expect(result.errors).toEqual([]);
  });

  it("skips a candidate with no article date under skipped_unverified_date", async () => {
    const service = newService("window", ingestWithArticleDate(undefined));

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.articlesIngested).toBe(0);
    expect(outcomes().map((o) => o.outcome)).toEqual(["skipped_unverified_date"]);
    expect(runSummary().unverifiedSearchDate).toBe(1);
    expect(result.errors).toEqual([]);
  });

  it("still ingests a candidate whose article date is inside the window", async () => {
    const articleDate = new Date(Date.now() - 2 * HOUR_MS).toISOString();
    const service = newService("window", ingestWithArticleDate(articleDate));

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.articlesIngested).toBe(1);
    expect(outcomes()[0]).toMatchObject({ outcome: "ingested", publishedDateSource: "article", effectiveDate: articleDate });
  });

  // Error arm: the page fetch for the date check fails; nothing is inserted with the search date.
  it("does not ingest when the article fetch for the date check fails", async () => {
    const ingestArticle = vi.fn().mockRejectedValue(new Error("Failed to extract content from URL: ECONNRESET"));
    const service = newService("window", ingestArticle);

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.articlesIngested).toBe(0);
    expect(outcomes().map((o) => o.outcome)).toEqual(["ingest_failed"]);
  });
});
