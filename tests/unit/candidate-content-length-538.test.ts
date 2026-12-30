import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #538 — a candidate_outcomes row did not say how much text the assessor
 * scored or whether that text was the search snippet or expanded full text; only
 * the run-level teaser counts hinted at it, and those were missing from the Run
 * summary line, the one line production keeps.
 * What: Pins `contentChars` and `expanded` on assessed outcomes (expanded teaser,
 * failed teaser fetch, full-text snippet), their absence on pre-assessment
 * outcomes, and `teaserExpanded` / `teaserFallback` on the Run summary line.
 * Test: `npx vitest run tests/unit/candidate-content-length-538.test.ts`. No network, no DB.
 */

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-538" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({ returning: async () => [{ id: "run-538", status: "running", ...data }] }),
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

const TEASER =
  "Anthropic shipped a new Claude Code release with background agents, according to a report published today on the subject.";
const FULL_TEXT = "Claude Code now runs background agents. ".repeat(40);
const LONG_SNIPPET = "A long Tavily snippet with full article text about AI coding tools. ".repeat(12);

function candidate(url: string, content: string, title = "AI coding tool news") {
  return {
    title,
    url,
    description: content.substring(0, 500),
    source: "example.com",
    publishedDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    content,
    score: 0.9,
    discoveredVia: "window" as const,
  };
}

function setup(results: ReturnType<typeof candidate>[], fetchImpl: (url: string) => Promise<string | null>) {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = {
    isConfigured: () => true,
    searchAINews: vi.fn().mockResolvedValue(results),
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
  ).mockImplementation(fetchImpl);
  return service;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("per-candidate content length and expansion (#538)", () => {
  it("records the expanded length and expanded=true when full text replaced the teaser", async () => {
    const url = "https://teaser.example/expanded";
    const service = setup([candidate(url, TEASER)], async () => FULL_TEXT);

    const result = await service.runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === url);
    expect(outcome).toMatchObject({ outcome: "quality_rejected", contentChars: FULL_TEXT.length, expanded: true });
  });

  it("records the snippet length and expanded=false when the teaser fetch failed", async () => {
    const url = "https://teaser.example/fallback";
    const service = setup([candidate(url, TEASER)], async () => {
      throw new Error("extractor down");
    });

    const result = await service.runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === url);
    expect(outcome).toMatchObject({
      outcome: "quality_rejected_unexpanded",
      contentChars: TEASER.length,
      expanded: false,
    });
  });

  it("records expanded=false for a snippet that already carried full text", async () => {
    const url = "https://example.com/full";
    const service = setup([candidate(url, LONG_SNIPPET)], async () => FULL_TEXT);

    const result = await service.runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === url);
    expect(outcome).toMatchObject({ contentChars: LONG_SNIPPET.length, expanded: false });
  });

  it("leaves contentChars and expanded off outcomes recorded before assessment", async () => {
    const dropped = "https://news.google.com/rss/articles/CBMiWkFVX3lxTE1fake?oc=5";
    const service = setup(
      [candidate(dropped, TEASER), candidate("https://example.com/kept", LONG_SNIPPET, "Vals ranks coding agents")],
      async () => FULL_TEXT
    );

    const result = await service.runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === dropped);
    expect(outcome?.outcome).toBe("skipped_unresolvable_host");
    expect(outcome).not.toHaveProperty("contentChars");
    expect(outcome).not.toHaveProperty("expanded");
  });
});

describe("Run summary teaser counts (#538)", () => {
  it("starts both counts at zero", () => {
    expect(emptyRunCounts()).toMatchObject({ teaserExpanded: 0, teaserFallback: 0 });
  });

  it("carries teaserExpanded and teaserFallback on the Run summary line", async () => {
    const service = setup(
      [
        candidate("https://teaser.example/a", TEASER, "Cursor ships agent mode for large repositories"),
        candidate("https://teaser.example/b", TEASER, "Windsurf pricing change hits enterprise teams"),
      ],
      async (url) => (url.endsWith("/a") ? FULL_TEXT : null)
    );
    const warn = vi.spyOn(loggers.api, "warn");
    const error = vi.spyOn(loggers.api, "error");

    await service.runDailyDiscovery({ days: 14 });

    const summaryCall = [...warn.mock.calls, ...error.mock.calls].find((call) => call[0] === RUN_SUMMARY_MSG);
    expect(summaryCall?.[1]).toMatchObject({ teaserExpanded: 1, teaserFallback: 1 });
  });
});
