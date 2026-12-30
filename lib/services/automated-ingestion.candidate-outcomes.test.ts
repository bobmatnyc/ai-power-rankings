import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression tests for #132 phase D — per-candidate outcomes on the run row.
 *
 * Why: the run row carried counts only, and `articlesSkippedStale` was not even
 * mapped in updateRun — it was computed every run and silently dropped. So "a
 * fresh candidate existed and failed to insert" and "no fresh candidate
 * existed" produced identical rows. The 2026-09-03 run passed 5 candidates
 * through quality and ingested 3; which two failed, and why, was unknowable.
 *
 * What: A fake `getDb()` simulates the automated_ingestion_runs table the same
 * way automated-ingestion.run-finalization.test.ts does, and additionally
 * records every `.set()` payload so a test can assert what the second write of
 * a two-attempt sequence actually carried. The error arms cover the two ways
 * the new fields must not be able to take a terminal write down with them: the
 * migration not being applied yet (Postgres 42703), and an outcome list that
 * cannot be serialized.
 *
 * Test: `npx vitest run lib/services/automated-ingestion.candidate-outcomes.test.ts`.
 */

const RUN_ID = "run-132-fixture";

// vi.mock() factories are hoisted above ordinary `const` declarations, so any
// mock state the factory closes over must be created via vi.hoisted() — see
// the same note in automated-ingestion.run-finalization.test.ts.
const { simulatedRow, updateBehavior, setPayloads, duplicateUrls, resetDbFixture } = vi.hoisted(
  () => {
    const row: Record<string, unknown> = {};
    const payloads: Record<string, unknown>[] = [];
    const dupes: string[] = [];
    const behavior: {
      failWith: (payload: Record<string, unknown>, callIndex: number) => unknown;
    } = { failWith: () => undefined };

    function reset(): void {
      for (const key of Object.keys(row)) delete row[key];
      Object.assign(row, {
        status: "running",
        completedAt: null,
        articlesDiscovered: 0,
        articlesPassedQuality: 0,
        articlesIngested: 0,
        articlesSkipped: 0,
        articlesSkippedSemantic: 0,
        articlesSkippedStale: 0,
        candidateOutcomes: [],
        rankingChanges: 0,
        estimatedCostUsd: "0",
      });
      payloads.length = 0;
      dupes.length = 0;
      behavior.failWith = () => undefined;
    }

    return {
      simulatedRow: row,
      updateBehavior: behavior,
      setPayloads: payloads,
      duplicateUrls: dupes,
      resetDbFixture: reset,
    };
  }
);

// Relative path — tsconfig excludes *.test.ts from `include`, so the "@/..."
// alias never resolves inside this file itself.
vi.mock("../db/connection", () => {
  let updateCallIndex = 0;

  return {
    getDb: () => ({
      // createRun(): db.execute(sql`insert into "automated_ingestion_runs" (...)
      // ... returning "id"`) since #134 — see automated-ingestion.create-run.test.ts.
      // resetDbFixture() above already seeds simulatedRow with the create-time
      // values, so this only has to hand back the id.
      execute: async () => ({ rows: [{ id: RUN_ID }] }),
      update: () => ({
        set: (data: Record<string, unknown>) => ({
          where: () => ({
            returning: async () => {
              updateCallIndex += 1;
              setPayloads.push(data);
              const failure = updateBehavior.failWith(data, updateCallIndex);
              if (failure) throw failure;
              Object.assign(simulatedRow, data);
              return [{ id: RUN_ID, ...simulatedRow }];
            },
          }),
        }),
      }),
      // checkDuplicates: `await ...where(...)`
      // getRecentArticleTitles: `...where(...).orderBy(...)`
      // updateRun's existence check: `...where(...).limit(1)`
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => Promise.resolve([]),
            limit: () => Promise.resolve([{ status: simulatedRow.status }]),
            then: (resolve: (value: unknown[]) => void) =>
              resolve(duplicateUrls.map((url) => ({ sourceUrl: url }))),
          }),
        }),
      }),
    }),
  };
});

import {
  AutomatedIngestionService,
  CANDIDATE_OUTCOME_LIMIT,
  OUTCOME_QUALITY_REASON_MAX_CHARS,
  OUTCOME_SNIPPET_MAX_CHARS,
  OUTCOME_TITLE_MAX_CHARS,
  collectRejectedUrls,
  cutWithoutLoneSurrogate,
  isUndefinedNewRunColumnError,
  outcomeSnippet,
  serializeCandidateOutcomes,
  type CandidateOutcome,
} from "./automated-ingestion.service";
import type { TavilySearchService } from "./tavily-search.service";
import type { BraveSearchService } from "./brave-search.service";
import type { ArticleQualityService } from "./article-quality.service";
import type { ArticleIngestionService } from "./article-ingestion.service";
import { SummaryRejectedError } from "../article-summary";
import { ArticleBodyRejectedError } from "./article-body-guard"; // #477
import type { DiscoveryPassListener } from "./discovery-pass-counts"; // #537

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function daysAgo(days: number): string {
  return new Date(Date.now() - days * MS_PER_DAY).toISOString();
}

/** One discovery result with enough content to skip the extraction chain. */
function searchResult(
  title: string,
  url: string,
  publishedDate: string | null,
  discoveredVia: "recency" | "window"
) {
  return {
    title,
    url,
    description: "A discovery fixture.",
    source: "example.com",
    publishedDate,
    // #476: repeated past TEASER_MAX_CHARS so no teaser fetch is attempted.
    content: (
      "A vendor announced something today. This fixture body exists only to " +
      "clear the 100-character sufficiency threshold so no extraction call is " +
      "attempted during the test run. "
    ).repeat(4),
    score: 0.9,
    discoveredVia,
  };
}

function injectServices(
  service: AutomatedIngestionService,
  results: ReturnType<typeof searchResult>[],
  ingestArticle: ReturnType<typeof vi.fn>
): void {
  const internal = service as unknown as {
    _tavilySearchService: Partial<TavilySearchService>;
    _braveSearchService: Partial<BraveSearchService>;
    _articleQualityService: Partial<ArticleQualityService>;
    _articleIngestionService: Partial<ArticleIngestionService>;
  };

  internal._tavilySearchService = {
    isConfigured: () => true,
    searchAINews: vi.fn().mockResolvedValue(results),
  } as unknown as Partial<TavilySearchService>;

  internal._braveSearchService = {
    isAvailable: () => false,
    searchAINews: vi.fn(),
  } as unknown as Partial<BraveSearchService>;

  internal._articleQualityService = {
    batchAssess: vi.fn().mockResolvedValue([]),
  } as unknown as Partial<ArticleQualityService>;

  internal._articleIngestionService = {
    ingestArticle,
  } as unknown as Partial<ArticleIngestionService>;
}

/** A Postgres undefined_column error, as node-postgres surfaces it. */
function undefinedColumnError(column: string): Error & { code: string } {
  const error = new Error(
    `column "${column}" of relation "automated_ingestion_runs" does not exist`
  ) as Error & { code: string };
  error.code = "42703";
  return error;
}

describe("serializeCandidateOutcomes (#132)", () => {
  it("caps the persisted list", () => {
    const outcomes: CandidateOutcome[] = Array.from({ length: 150 }, (_, i) => ({
      url: `https://example.com/${i}`,
      discoveredVia: "window" as const,
      sourceDate: null,
      provisionalDate: null,
      outcome: "skipped_stale" as const,
    }));

    expect(serializeCandidateOutcomes(outcomes)).toHaveLength(CANDIDATE_OUTCOME_LIMIT);
  });

  it("throws on a list the jsonb column could not hold", () => {
    const circular: Record<string, unknown> = { url: "https://example.com/a" };
    circular.self = circular;

    // Match on the circular-structure message specifically: a bare toThrow()
    // would also pass against a build where the function does not exist.
    expect(() => serializeCandidateOutcomes([circular as unknown as CandidateOutcome])).toThrow(
      /circular/i
    );
  });
});

describe("isUndefinedNewRunColumnError (#132)", () => {
  it("recognizes a 42703 naming candidate_outcomes", () => {
    expect(isUndefinedNewRunColumnError(undefinedColumnError("candidate_outcomes"))).toBe(true);
  });

  it("recognizes a 42703 naming articles_skipped_stale", () => {
    expect(isUndefinedNewRunColumnError(undefinedColumnError("articles_skipped_stale"))).toBe(true);
  });

  it("rejects a 42703 naming some other column", () => {
    expect(isUndefinedNewRunColumnError(undefinedColumnError("ranking_changes"))).toBe(false);
  });

  it("rejects a connection failure", () => {
    expect(isUndefinedNewRunColumnError(new Error("Connection terminated unexpectedly"))).toBe(
      false
    );
  });
});

describe("AutomatedIngestionService - candidate outcomes (#132)", () => {
  let service: AutomatedIngestionService;
  let ingestArticle: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetDbFixture();
    service = new AutomatedIngestionService();
    ingestArticle = vi.fn().mockResolvedValue({ id: "article-1", rankingChangesApplied: 0 });
  });

  /**
   * The core diagnostic gap. A run with one ingest, one stale skip and one URL
   * duplicate must read back as exactly that — pre-fix the row carried three
   * counters, no stale count at all, and no per-candidate detail.
   */
  it("persists the stale count and one outcome entry per candidate", async () => {
    duplicateUrls.push("https://example.com/already-have-it");
    injectServices(
      service,
      [
        searchResult(
          "Agentic coding assistant ships terminal mode",
          "https://example.com/fresh",
          daysAgo(21),
          "recency"
        ),
        searchResult(
          "Funding round closes for coding infrastructure vendor",
          "https://example.com/stale",
          daysAgo(60),
          "window"
        ),
        searchResult(
          "Editor plugin adds inline code review widget",
          "https://example.com/already-have-it",
          daysAgo(2),
          "window"
        ),
      ],
      ingestArticle
    );

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.articlesIngested).toBe(1);
    expect(simulatedRow.articlesSkippedStale).toBe(1);

    const persisted = simulatedRow.candidateOutcomes as CandidateOutcome[];
    const byUrl = new Map(persisted.map((entry) => [entry.url, entry]));

    expect(byUrl.get("https://example.com/stale")?.outcome).toBe("skipped_stale");
    expect(byUrl.get("https://example.com/already-have-it")?.outcome).toBe("skipped_duplicate");
    expect(byUrl.get("https://example.com/fresh")?.outcome).toBe("ingested");
    expect(byUrl.get("https://example.com/fresh")?.discoveredVia).toBe("recency");
  });

  it("records an ingest failure as its own outcome", async () => {
    ingestArticle.mockRejectedValue(new Error("insert exploded"));
    injectServices(
      service,
      [
        searchResult(
          "Agentic coding assistant ships terminal mode",
          "https://example.com/fresh",
          daysAgo(1),
          "window"
        ),
      ],
      ingestArticle
    );

    await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    const persisted = persistedCandidates();
    expect(persisted).toHaveLength(1);
    expect(persisted[0].outcome).toBe("ingest_failed");
    expect(persisted[0].reason).toContain("insert exploded");
  });
});

describe("AutomatedIngestionService - quality reject record (#179)", () => {
  it("records title, both scores and the untruncated reason for a quality reject", async () => {
    resetDbFixture();
    const service = new AutomatedIngestionService();
    const ingestArticle = vi.fn();
    injectServices(
      service,
      [
        searchResult(
          "Vendor teases an unreleased coding agent",
          "https://example.com/rejected",
          daysAgo(1),
          "window"
        ),
      ],
      ingestArticle
    );
    const longReason = "Rejected because the piece is speculative. ".repeat(10);
    expect(longReason.length).toBeGreaterThan(120);
    (
      service as unknown as { _articleQualityService: { batchAssess: ReturnType<typeof vi.fn> } }
    )._articleQualityService.batchAssess = vi.fn().mockResolvedValue([
      {
        qualityScore: 4,
        relevanceScore: 3,
        credibilityScore: 5,
        reasoning: longReason,
        suggestedCategories: [],
        shouldIngest: false,
        estimatedCost: 0,
      },
    ]);

    await service.runDailyDiscovery({ maxArticles: 5 });

    const persisted = persistedCandidates();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      outcome: "quality_rejected",
      title: "Vendor teases an unreleased coding agent",
      averageScore: 4,
      relevanceScore: 3,
      reason: longReason,
    });
    expect(ingestArticle).not.toHaveBeenCalled();
  });
});

describe("AutomatedIngestionService.updateRun - #132 error arms", () => {
  let service: AutomatedIngestionService;

  beforeEach(() => {
    resetDbFixture();
    service = new AutomatedIngestionService();
  });

  const terminalWrite = {
    status: "completed" as const,
    articlesDiscovered: 7,
    articlesIngested: 2,
    articlesSkippedStale: 3,
    candidateOutcomes: [
      {
        url: "https://example.com/a",
        discoveredVia: "recency" as const,
        sourceDate: null,
        provisionalDate: null,
        outcome: "ingested" as const,
      },
    ],
  };

  /**
   * Deploy-before-migration. Without the retry arm the first 42703 takes the
   * terminal status and every existing counter down with it, recreating the
   * stuck-'running' rows #124 fixed.
   */
  it("retries without the new columns when the migration has not been applied", async () => {
    // The fixture's own call index spans the whole file, so count attempts
    // locally: only this test's FIRST write must fail.
    let attempts = 0;
    updateBehavior.failWith = () => {
      attempts += 1;
      return attempts === 1 ? undefinedColumnError("candidate_outcomes") : undefined;
    };

    await service.updateRun(RUN_ID, terminalWrite);

    expect(setPayloads).toHaveLength(2);
    const second = setPayloads[1];
    expect(second.status).toBe("completed");
    expect(second.articlesDiscovered).toBe(7);
    expect(second.articlesIngested).toBe(2);
    expect(second.completedAt).toBeInstanceOf(Date);
    expect("candidateOutcomes" in second).toBe(false);
    expect("articlesSkippedStale" in second).toBe(false);

    expect(simulatedRow.status).toBe("completed");
    expect(simulatedRow.articlesIngested).toBe(2);
  });

  /**
   * The arm must be narrow. A dropped connection is not a schema problem, so
   * updateRun still throws and finalizeRun's retry (not this arm) handles it.
   */
  it("does not strip the new columns for any other error class", async () => {
    updateBehavior.failWith = () => new Error("Connection terminated unexpectedly");

    await expect(service.updateRun(RUN_ID, terminalWrite)).rejects.toThrow(
      /Connection terminated unexpectedly/
    );

    expect(setPayloads).toHaveLength(1);
    expect(setPayloads[0].articlesSkippedStale).toBe(3);
  });

  /**
   * The outcome list is diagnostic detail. Serializing it must never be able to
   * cost the run its terminal status and counters.
   */
  it("still lands the terminal status and counters when the outcome list cannot be serialized", async () => {
    const circular: Record<string, unknown> = { url: "https://example.com/a" };
    circular.self = circular;

    await service.updateRun(RUN_ID, {
      ...terminalWrite,
      candidateOutcomes: [circular as unknown as CandidateOutcome],
    });

    expect(setPayloads).toHaveLength(1);
    expect(setPayloads[0].status).toBe("completed");
    expect(setPayloads[0].articlesIngested).toBe(2);
    expect(setPayloads[0].articlesSkippedStale).toBe(3);
    expect("candidateOutcomes" in setPayloads[0]).toBe(false);

    expect(simulatedRow.status).toBe("completed");
    expect(simulatedRow.articlesIngested).toBe(2);
  });
});

describe("AutomatedIngestionService - summary rejection (#180)", () => {
  let service: AutomatedIngestionService;
  let ingestArticle: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetDbFixture();
    service = new AutomatedIngestionService();
    ingestArticle = vi.fn();
  });

  const candidates = [
    searchResult("Vendor ships a coding terminal agent", "https://example.com/bad", daysAgo(1), "window"),
    searchResult("Editor adds inline code review", "https://example.com/good", daysAgo(1), "window"),
  ];

  it("marks only the rejected candidate, keeps ingesting the rest, and does not fail the run", async () => {
    ingestArticle.mockImplementation(async (input: { input: string }) => {
      if (input.input.endsWith("/bad")) {
        throw new SummaryRejectedError(["word_count_below_min (79<80)"]);
      }
      return { id: "article-1", rankingChangesApplied: 0 };
    });
    injectServices(service, candidates, ingestArticle);

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(ingestArticle).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("completed");
    expect(result.errors).toEqual([]);
    expect(result.articlesIngested).toBe(1);

    const persisted = simulatedRow.candidateOutcomes as CandidateOutcome[];
    const byUrl = new Map(persisted.map((entry) => [entry.url, entry]));
    expect(byUrl.get("https://example.com/bad")).toMatchObject({
      outcome: "summary_rejected",
      title: "Vendor ships a coding terminal agent",
      reason: "summary_rejected: word_count_below_min (79<80)",
    });
    expect(byUrl.get("https://example.com/good")?.outcome).toBe("ingested");
  });

  it("completes the run when every candidate's summary is rejected", async () => {
    ingestArticle.mockRejectedValue(new SummaryRejectedError(["no_sentence_end"]));
    injectServices(service, candidates, ingestArticle);

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.status).toBe("completed");
    expect(result.errors).toEqual([]);
    expect(result.articlesIngested).toBe(0);
    const outcomes = persistedCandidates().map((o) => o.outcome);
    expect(outcomes).toEqual(["summary_rejected", "summary_rejected"]);
  });
});

describe("AutomatedIngestionService - article body rejection (#477)", () => {
  beforeEach(() => {
    resetDbFixture();
  });

  it("records a rejected body as extraction_failed, keeps ingesting, and does not fail the run", async () => {
    const service = new AutomatedIngestionService();
    const ingestArticle = vi.fn(async (input: { input: string }) => {
      if (input.input.endsWith("/banner")) {
        throw new ArticleBodyRejectedError("boilerplate_body", "12<100 chars");
      }
      return { id: "article-1", rankingChangesApplied: 0 };
    });
    injectServices(
      service,
      [
        searchResult("Vercel board and coding agent swarms", "https://example.com/banner", daysAgo(1), "window"),
        searchResult("Editor adds inline code review", "https://example.com/good", daysAgo(1), "window"),
      ],
      ingestArticle
    );

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    expect(result.status).toBe("completed");
    expect(result.errors).toEqual([]);
    expect(result.articlesIngested).toBe(1);
    const persisted = simulatedRow.candidateOutcomes as CandidateOutcome[];
    const rejected = persisted.filter((entry) => entry.outcome === "extraction_failed");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      url: "https://example.com/banner",
      reason: expect.stringContaining("boilerplate_body"),
    });
  });
});

/** #476: the persisted list leads with a `run_counts` entry; candidate assertions skip it. */
function persistedCandidates(): CandidateOutcome[] {
  return (simulatedRow.candidateOutcomes as Array<{ outcome: string }>).filter(
    (entry) => entry.outcome !== "run_counts"
  ) as CandidateOutcome[];
}

// #537: each outcome records the query pass that returned its URL and a bounded snippet.
describe("candidate outcome pass and snippet (#537)", () => {
  it("records the pass the funnel credited and the search snippet", async () => {
    resetDbFixture();
    const service = new AutomatedIngestionService();
    const ingestArticle = vi.fn().mockResolvedValue({ id: "article-1", rankingChangesApplied: 0 });
    const recency = {
      ...searchResult("Coding agent ships", "https://example.com/recency", daysAgo(1), "recency"),
      description: "  Coding agent\n ships   a terminal mode.  ",
    };
    const primary = searchResult("Editor adds code review", "https://example.com/primary", daysAgo(1), "window");
    const vendor = searchResult("Vendor coding release notes", "https://example.com/vendor", daysAgo(90), "window");
    injectServices(service, [], ingestArticle);
    (service as unknown as { _tavilySearchService: { searchAINews: unknown } })._tavilySearchService.searchAINews =
      vi.fn(async (opts: { onPass?: DiscoveryPassListener }) => {
        opts.onPass?.("recency", 1, { results: [recency] });
        opts.onPass?.("primary", 1, { results: [primary] });
        opts.onPass?.("vendor", 1, { results: [vendor] });
        return [recency, primary, vendor];
      });

    await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    const byUrl = new Map(persistedCandidates().map((e) => [e.url, e]));
    expect(byUrl.get("https://example.com/recency")).toMatchObject({
      discoveredVia: "recency",
      discoveryPass: "recency",
      snippet: "Coding agent ships a terminal mode.",
    });
    expect(byUrl.get("https://example.com/primary")).toMatchObject({
      discoveredVia: "window",
      discoveryPass: "primary",
      snippet: "A discovery fixture.",
    });
    expect(byUrl.get("https://example.com/vendor")).toMatchObject({
      outcome: "skipped_stale",
      discoveryPass: "vendor",
    });
  });

  it("omits discoveryPass when no pass reported the URL", async () => {
    resetDbFixture();
    const service = new AutomatedIngestionService();
    const ingestArticle = vi.fn().mockResolvedValue({ id: "article-1", rankingChangesApplied: 0 });
    injectServices(
      service,
      [searchResult("Coding agent ships", "https://example.com/fresh", daysAgo(1), "window")],
      ingestArticle
    );

    await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    const [entry] = persistedCandidates();
    expect(entry.discoveryPass).toBeUndefined();
    expect("discoveryPass" in entry).toBe(false);
    expect(entry.snippet).toBe("A discovery fixture.");
  });

  it.each([
    [{ description: "x".repeat(1000) }, "x".repeat(OUTCOME_SNIPPET_MAX_CHARS)],
    [{ description: "", content: "  from\tcontent " }, "from content"],
    [{ description: "   ", content: undefined }, undefined],
    [{}, undefined],
    [{ description: 42, content: null }, undefined],
  ])("outcomeSnippet(%j) is bounded or absent", (item, expected) => {
    expect(outcomeSnippet(item)).toBe(expected);
  });

  // #537: an emoji is two UTF-16 units; a cut between them leaves a lone surrogate jsonb rejects.
  const ROCKET = String.fromCodePoint(0x1f680);

  it("never ends a snippet on half of an emoji straddling the bound", () => {
    const description = "x".repeat(OUTCOME_SNIPPET_MAX_CHARS - 1) + ROCKET + " tail";
    expect(description.charCodeAt(OUTCOME_SNIPPET_MAX_CHARS - 1)).toBe(ROCKET.charCodeAt(0));
    const snippet = outcomeSnippet({ description }) ?? "";
    expect(snippet.isWellFormed()).toBe(true);
    expect(snippet).toBe("x".repeat(OUTCOME_SNIPPET_MAX_CHARS - 1));
    expect(snippet.length).toBeLessThanOrEqual(OUTCOME_SNIPPET_MAX_CHARS);
  });

  it.each([
    ["an emoji inside the bound", "ab" + ROCKET + "cd", 4, "ab" + ROCKET],
    ["an emoji straddling the bound", "abc" + ROCKET, 4, "abc"],
    ["no surrogate", "abcdef", 4, "abcd"],
    ["shorter than the bound", "ab", 4, "ab"],
  ])("cutWithoutLoneSurrogate keeps whole code points: %s", (_label, text, max, expected) => {
    const cut = cutWithoutLoneSurrogate(text, max);
    expect(cut).toBe(expected);
    expect(cut.length).toBeLessThanOrEqual(max);
    expect(cut.isWellFormed()).toBe(true);
  });

  it("never persists a title ending on half of an emoji straddling the bound", async () => {
    resetDbFixture();
    const service = new AutomatedIngestionService();
    const ingestArticle = vi.fn().mockResolvedValue({ id: "article-1", rankingChangesApplied: 0 });
    const title = "x".repeat(OUTCOME_TITLE_MAX_CHARS - 1) + ROCKET + " coding agent";
    injectServices(
      service,
      [searchResult(title, "https://example.com/emoji-title", daysAgo(1), "window")],
      ingestArticle
    );

    await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    const [entry] = persistedCandidates();
    expect(entry.title?.isWellFormed()).toBe(true);
    expect(entry.title).toBe("x".repeat(OUTCOME_TITLE_MAX_CHARS - 1));
  });

  it("credits a URL two passes returned to the first pass, with its snippet", async () => {
    resetDbFixture();
    const service = new AutomatedIngestionService();
    const ingestArticle = vi.fn().mockResolvedValue({ id: "article-1", rankingChangesApplied: 0 });
    const url = "https://example.com/both-passes";
    const fromRecency = {
      ...searchResult("Coding agent ships", url, daysAgo(1), "recency"),
      description: "Recency snippet.",
    };
    const fromPrimary = {
      ...searchResult("Coding agent ships", url, daysAgo(1), "window"),
      description: "Primary snippet.",
    };
    injectServices(service, [], ingestArticle);
    (service as unknown as { _tavilySearchService: { searchAINews: unknown } })._tavilySearchService.searchAINews =
      vi.fn(async (opts: { onPass?: DiscoveryPassListener }) => {
        opts.onPass?.("recency", 1, { results: [fromRecency] });
        opts.onPass?.("primary", 1, { results: [fromPrimary] });
        return [fromRecency, fromPrimary];
      });

    await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    const entries = persistedCandidates().filter((e) => e.url === url);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry).toMatchObject({ discoveryPass: "recency", snippet: "Recency snippet." });
    }
  });

  it("reads an old row without discoveryPass or snippet", () => {
    // A row persisted before #537: none of the new fields.
    const oldRow = {
      url: "https://example.com/old",
      discoveredVia: "window",
      sourceDate: null,
      provisionalDate: null,
      outcome: "quality_rejected",
      reason: "off topic",
    };
    const run = { createdAt: new Date().toISOString(), candidateOutcomes: [oldRow] };
    expect(() => collectRejectedUrls([run], Date.now())).not.toThrow();
    expect(collectRejectedUrls([run], Date.now())).toEqual(new Set(["https://example.com/old"]));
    const entry = oldRow as CandidateOutcome;
    expect(entry.discoveryPass ?? "unknown").toBe("unknown");
    expect(entry.snippet?.length ?? 0).toBe(0);
    expect(() => serializeCandidateOutcomes([entry])).not.toThrow();
  });
});

// #550: the reason and url cuts were plain substrings; an emoji straddling the
// bound left a lone high surrogate, which jsonb rejects on the run row write.
describe("candidate outcome reason and url cuts keep whole code points (#550)", () => {
  const ROCKET = String.fromCodePoint(0x1f680);
  /** The non-quality reason bound in recordOutcome. */
  const OTHER_REASON_MAX_CHARS = 120;
  /** The url bound in recordOutcome. */
  const OUTCOME_URL_MAX_CHARS = 300;

  beforeEach(() => {
    resetDbFixture();
  });

  it("never persists a quality-rejection reason ending on half of an emoji at the 2000 bound", async () => {
    const service = new AutomatedIngestionService();
    const ingestArticle = vi.fn();
    injectServices(
      service,
      [searchResult("Vendor teases a coding agent", "https://example.com/r2000", daysAgo(1), "window")],
      ingestArticle
    );
    const reasoning = "x".repeat(OUTCOME_QUALITY_REASON_MAX_CHARS - 1) + ROCKET + " tail";
    expect(reasoning.charCodeAt(OUTCOME_QUALITY_REASON_MAX_CHARS - 1)).toBe(ROCKET.charCodeAt(0));
    (
      service as unknown as { _articleQualityService: { batchAssess: ReturnType<typeof vi.fn> } }
    )._articleQualityService.batchAssess = vi.fn().mockResolvedValue([
      {
        qualityScore: 4,
        relevanceScore: 3,
        credibilityScore: 5,
        reasoning,
        suggestedCategories: [],
        shouldIngest: false,
        estimatedCost: 0,
      },
    ]);

    await service.runDailyDiscovery({ maxArticles: 5 });

    const [entry] = persistedCandidates();
    expect(entry.outcome).toBe("quality_rejected");
    expect(entry.reason?.isWellFormed()).toBe(true);
    expect(entry.reason).toBe("x".repeat(OUTCOME_QUALITY_REASON_MAX_CHARS - 1));
  });

  it("never persists an ingest-failure reason ending on half of an emoji at the 120 bound", async () => {
    const service = new AutomatedIngestionService();
    const message = "x".repeat(OTHER_REASON_MAX_CHARS - 1) + ROCKET + " tail";
    expect(message.charCodeAt(OTHER_REASON_MAX_CHARS - 1)).toBe(ROCKET.charCodeAt(0));
    const ingestArticle = vi.fn().mockRejectedValue(new Error(message));
    injectServices(
      service,
      [searchResult("Agentic coding assistant ships terminal mode", "https://example.com/r120", daysAgo(1), "window")],
      ingestArticle
    );

    await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    const [entry] = persistedCandidates();
    expect(entry.outcome).toBe("ingest_failed");
    expect(entry.reason?.isWellFormed()).toBe(true);
    expect(entry.reason).toBe("x".repeat(OTHER_REASON_MAX_CHARS - 1));
  });

  it("never persists a url ending on half of an emoji at the 300 bound", async () => {
    const service = new AutomatedIngestionService();
    const ingestArticle = vi.fn().mockResolvedValue({ id: "article-1", rankingChangesApplied: 0 });
    const prefix = "https://example.com/post-";
    const url = prefix + "x".repeat(OUTCOME_URL_MAX_CHARS - 1 - prefix.length) + ROCKET + "-tail";
    expect(url.charCodeAt(OUTCOME_URL_MAX_CHARS - 1)).toBe(ROCKET.charCodeAt(0));
    injectServices(
      service,
      [searchResult("Agentic coding assistant ships terminal mode", url, daysAgo(1), "window")],
      ingestArticle
    );

    await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    const [entry] = persistedCandidates();
    expect(entry.url.isWellFormed()).toBe(true);
    expect(entry.url).toBe(url.substring(0, OUTCOME_URL_MAX_CHARS - 1));
  });
});
