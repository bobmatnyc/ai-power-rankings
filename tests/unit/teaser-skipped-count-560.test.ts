import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #560 — teasers flagged for expansion but skipped by the per-run cap or
 * the time budget had no run-level count; it was only implied as flagged minus
 * expanded minus fallback.
 * What: Runs a cap-limited pipeline that mixes expanded, failed, not-attempted
 * and not-flagged candidates, and pins `teaserSkipped` on the persisted
 * `run_counts` entry and the Run summary line to the number of `not_attempted`
 * outcomes. Also pins that a pre-#560 `run_counts` row still parses.
 * Test: `npx vitest run tests/unit/teaser-skipped-count-560.test.ts`. No network, no DB.
 */

const { setPayloads } = vi.hoisted(() => ({ setPayloads: [] as Record<string, unknown>[] }));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-560" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            setPayloads.push(data);
            return [{ id: "run-560", status: "running", ...data }];
          },
        }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: "running" }]),
          then: (resolve: (value: unknown[]) => void) => resolve([]),
        }),
      }),
    }),
  }),
}));

import { loggers } from "../../lib/logger";
import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { emptyRunCounts, RUN_SUMMARY_MSG } from "../../lib/services/ingestion-run-summary";
import { formatRunCountsLine } from "../../scripts/check-ingestion-gap.mjs";

const TEASER =
  "Anthropic shipped a new Claude Code release with background agents, according to a report published today on the subject.";
const FULL_TEXT = "Claude Code now runs background agents. ".repeat(40);
const LONG_SNIPPET = "A long Tavily snippet with full article text about AI coding tools. ".repeat(12);

const EXPANDED = "https://teaser.example/expanded";
const FAILED = "https://teaser.example/failed";
const SKIPPED_1 = "https://teaser.example/skipped-1";
const SKIPPED_2 = "https://teaser.example/skipped-2";
const FULL = "https://example.com/full";
// One date for every fixture: sortByFreshness orders by date, so per-call Date.now() reorders them under load.
const PUBLISHED = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

function candidate(url: string, content: string, title: string) {
  return {
    title,
    url,
    description: content.substring(0, 500),
    source: "example.com",
    publishedDate: PUBLISHED,
    content,
    score: 0.9,
    discoveredVia: "window" as const,
  };
}

function cappedService(): AutomatedIngestionService {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = {
    isConfigured: () => true,
    searchAINews: vi.fn().mockResolvedValue([
      candidate(EXPANDED, TEASER, "Cursor ships agent mode for large repositories"),
      candidate(FAILED, TEASER, "Windsurf pricing change hits enterprise teams"),
      candidate(SKIPPED_1, TEASER, "GitHub Copilot adds code review for pull requests"),
      candidate(SKIPPED_2, TEASER, "Devin raises funding round led by venture firm"),
      candidate(FULL, LONG_SNIPPET, "Vals ranks coding agents on a new benchmark"),
    ]),
  };
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  internal._articleQualityService = {
    batchAssess: vi.fn(async (items: unknown[]) =>
      items.map(() => ({
        shouldIngest: false,
        qualityScore: 3,
        relevanceScore: 3,
        credibilityScore: 3,
        reasoning: "fixture",
        estimatedCost: 0,
      }))
    ),
  };
  internal._articleIngestionService = { ingestArticle: vi.fn() };
  vi.spyOn(
    service as unknown as { fetchArticleContent: (url: string) => Promise<string | null> },
    "fetchArticleContent"
  ).mockImplementation(async (url) => (url === EXPANDED ? FULL_TEXT : null));
  // Two of the four teasers fit under the cap; the other two are skipped.
  internal.teaserBudget = { maxPerRun: 2, perTeaserTimeoutMs: 10_000, concurrency: 1, stopAfterRunMs: 60_000 };
  return service;
}

afterEach(() => {
  vi.restoreAllMocks();
  setPayloads.length = 0;
});

describe("teaserSkipped run count (#560)", () => {
  it("starts at zero", () => {
    expect(emptyRunCounts().teaserSkipped).toBe(0);
  });

  it("counts not_attempted outcomes in run_counts and on the Run summary line for a cap-limited run", async () => {
    const warn = vi.spyOn(loggers.api, "warn");
    const error = vi.spyOn(loggers.api, "error");

    const result = await cappedService().runDailyDiscovery({ days: 14 });

    const expansionOf = (url: string) => result.candidateOutcomes.find((o) => o.url === url)?.expansion;
    expect([EXPANDED, FAILED, SKIPPED_1, SKIPPED_2, FULL].map(expansionOf)).toEqual([
      "expanded",
      "failed",
      "not_attempted",
      "not_attempted",
      "not_flagged",
    ]);
    const notAttempted = result.candidateOutcomes.filter((o) => o.expansion === "not_attempted").length;
    expect(notAttempted).toBe(2);

    const final = setPayloads.filter((p) => p.candidateOutcomes !== undefined).at(-1);
    const runCounts = (final?.candidateOutcomes as Array<Record<string, unknown>> | undefined)?.[0];
    expect(runCounts).toMatchObject({
      outcome: "run_counts",
      teaserExpanded: 1,
      teaserFallback: 1,
      teaserSkipped: notAttempted,
    });

    const summaryCall = [...warn.mock.calls, ...error.mock.calls].find((call) => call[0] === RUN_SUMMARY_MSG);
    expect(summaryCall?.[1]).toMatchObject({ teaserExpanded: 1, teaserFallback: 1, teaserSkipped: notAttempted });
  });

  it("still parses a run_counts row written before #560", () => {
    const before = [{ outcome: "run_counts", teaserExpanded: 1, previouslyRejected: 0, teaserFallback: 2 }];
    const after = [{ ...before[0], teaserSkipped: 3 }];
    const line = "RUN_COUNTS teaser_expanded=1 previously_rejected=0 teaser_fallback=2";
    expect(formatRunCountsLine(before)).toBe(line);
    expect(formatRunCountsLine(after)).toBe(line);
  });
});
