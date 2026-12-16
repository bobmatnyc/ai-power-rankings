import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: ar-Tij@1215 — old vendor pages passed the search-date gate and the
 * quality LLM, then were refused at insert as `stale_article_date`. Only
 * `quality_rejected` URLs were remembered, so the same pages came back daily,
 * cost an LLM call each and took content-prep slots.
 * What: A fake getDb() answers the prior-runs query with `priorRuns` (as in
 * ingestion-rejected-url-memory-476.test.ts). Covers the cross-run skip, the
 * gate-stale exclusion, and that the skip runs before the maxArticles * 2 cap.
 */

const { priorRuns } = vi.hoisted(() => ({
  priorRuns: [] as Array<{ createdAt: Date; candidateOutcomes: unknown }>,
}));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-stale" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => [{ id: "run-stale", status: "running", ...data }],
        }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: "running" }]),
          then: (resolve: (value: unknown[]) => void) => {
            const isRunsRead = !!fields && "candidateOutcomes" in fields;
            return resolve(isRunsRead ? priorRuns : []);
          },
        }),
      }),
    }),
  }),
}));

import {
  AutomatedIngestionService,
  collectRejectedUrls,
} from "../../lib/services/automated-ingestion.service";
import { PublishedDateRejectedError } from "../../lib/services/published-date-resolver";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const STALE_URL = "https://openai.com/index/old-release";
const FRESH_URL = "https://example.com/agentic-coding-news";

function candidate(title: string, url: string, daysOld = 1) {
  return {
    title,
    url,
    description: "fixture",
    source: "example.com",
    publishedDate: new Date(Date.now() - daysOld * MS_PER_DAY).toISOString(),
    // Long enough to count as full text, so no extraction is attempted.
    content: `${title}. ${"An AI coding tool shipped a new release with agent features. ".repeat(12)}`,
    score: 0.9,
    discoveredVia: "window" as const,
  };
}

function setup(
  results: ReturnType<typeof candidate>[],
  ingestArticle: (req: { input: string }) => Promise<unknown>
) {
  const service = new AutomatedIngestionService();
  const batchAssess = vi.fn(async (items: Array<{ url: string }>) =>
    items.map(() => ({
      shouldIngest: true,
      qualityScore: 9,
      relevanceScore: 9,
      credibilityScore: 9,
      reasoning: "on-topic",
      estimatedCost: 0,
    }))
  );
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = {
    isConfigured: () => true,
    searchAINews: vi.fn().mockResolvedValue(results),
  };
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  internal._articleQualityService = { batchAssess };
  internal._articleIngestionService = { ingestArticle: vi.fn(ingestArticle) };
  return { service, batchAssess };
}

const assessedUrlsOf = (batchAssess: ReturnType<typeof setup>["batchAssess"]): string[] =>
  batchAssess.mock.calls.flatMap((call) => (call[0] as Array<{ url: string }>).map((a) => a.url));

const staleAtInsert = async (): Promise<never> => {
  throw new PublishedDateRejectedError(
    "stale_article_date",
    new Date(Date.now() - 200 * MS_PER_DAY),
    "article date outside 14d window"
  );
};

describe("stale-dated URL memory (ar-Tij@1215)", () => {
  beforeEach(() => {
    priorRuns.length = 0;
  });

  it("skips, before the quality LLM, a URL refused at insert as stale_article_date in a prior run", async () => {
    const first = setup([candidate("Old vendor page", STALE_URL)], staleAtInsert);
    const run1 = await first.service.runDailyDiscovery({ days: 14 });
    expect(run1.candidateOutcomes.find((o) => o.url === STALE_URL)?.outcome).toBe("skipped_stale");

    priorRuns.push({ createdAt: new Date(), candidateOutcomes: run1.candidateOutcomes });
    const second = setup(
      [candidate("Old vendor page", STALE_URL), candidate("Agentic coding tool ships", FRESH_URL)],
      async () => ({ id: "a1" })
    );
    const run2 = await second.service.runDailyDiscovery({ days: 14 });

    const assessed = assessedUrlsOf(second.batchAssess);
    expect(assessed).not.toContain(STALE_URL);
    expect(assessed).toContain(FRESH_URL);
    expect(run2.candidateOutcomes.find((o) => o.url === STALE_URL)?.outcome).toBe(
      "skipped_previously_rejected"
    );
  });

  it("does not remember a URL dropped at the search-date gate (no LLM call was spent on it)", () => {
    const now = Date.now();
    const urls = collectRejectedUrls(
      [
        {
          createdAt: new Date(now),
          candidateOutcomes: [
            { url: "https://a.example/gate", outcome: "skipped_stale", reason: "source date outside 14d window" },
            {
              url: "https://a.example/insert",
              outcome: "skipped_stale",
              reason: "published_date_rejected: stale_article_date (article date outside 14d window)",
            },
          ],
        },
      ],
      now
    );
    expect([...urls]).toEqual(["https://a.example/insert"]);
  });

  it("excludes remembered stale URLs before the content-prep cap, so the freed slots go to new candidates", async () => {
    // maxArticles 1 -> content-prep cap of 2. The two remembered pages sort first (fresher search date).
    const staleA = "https://openai.com/index/old-a";
    const staleB = "https://openai.com/index/old-b";
    priorRuns.push({
      createdAt: new Date(),
      candidateOutcomes: [staleA, staleB].map((url) => ({
        url,
        discoveredVia: "window",
        sourceDate: null,
        provisionalDate: null,
        outcome: "skipped_stale",
        reason: "published_date_rejected: stale_article_date (article date outside 14d window)",
      })),
    });
    const { service, batchAssess } = setup(
      [
        candidate("Old vendor page A", staleA, 1),
        candidate("Old vendor page B", staleB, 1),
        candidate("Agentic coding tool ships", FRESH_URL, 3),
      ],
      async () => ({ id: "a1" })
    );

    await service.runDailyDiscovery({ days: 14, maxArticles: 1 });

    expect(assessedUrlsOf(batchAssess)).toEqual([FRESH_URL]);
  });
});
