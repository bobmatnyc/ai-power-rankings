import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #552 — a fetch error message cut at 100 UTF-16 units through an emoji
 * left a lone high surrogate in the fetch-failure summary. That line reaches
 * automated_ingestion_runs.error_log (jsonb), Postgres rejects it, and the run
 * row stays `running`.
 * What: Drives the real runDailyDiscovery with one candidate whose content
 * fetch throws a message that puts an emoji across the 100-unit cut. Asserts
 * every string in `result.errors` is well formed and the summary line carries
 * the exact surrogate-safe cut (99 units).
 * Test: `npx vitest run tests/unit/fetch-failure-surrogate-552.test.ts`. No network, no DB.
 */

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-552" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({ returning: async () => [{ id: "run-552", status: "running", ...data }] }),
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

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { FETCH_FAILURE_PREFIX } from "../../lib/services/ingestion-run-summary";

// 99 ASCII units, then an emoji (2 units) at indices 99-100: a cut at 100 halves it.
const PREFIX = "x".repeat(99);
const ERROR_MESSAGE = `${PREFIX}\u{1F600} extractor exploded`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fetch-failure reason cut (#552)", () => {
  it("keeps every result error well formed when the cut lands inside an emoji", async () => {
    const service = new AutomatedIngestionService();
    const internal = service as unknown as Record<string, unknown>;
    internal._tavilySearchService = {
      isConfigured: () => true,
      searchAINews: vi.fn().mockResolvedValue([
        {
          title: "AI coding tool news",
          url: "https://example.com/story-552",
          description: "Discovery fixture.",
          source: "example.com",
          publishedDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
          content: "short", // below the 100-char snippet bar, so the fetch chain runs
          score: 0.9,
          discoveredVia: "window" as const,
        },
      ]),
    };
    internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
    internal._articleQualityService = { batchAssess: vi.fn(async () => []) };
    internal._articleIngestionService = { ingestArticle: vi.fn() };
    vi.spyOn(
      service as unknown as { fetchArticleContent: (url: string) => Promise<string | null> },
      "fetchArticleContent"
    ).mockRejectedValue(new Error(ERROR_MESSAGE));

    const result = await service.runDailyDiscovery({ days: 14 });

    for (const error of result.errors) expect(error.isWellFormed(), JSON.stringify(error)).toBe(true);
    const summary = result.errors.find((e) => e.startsWith(FETCH_FAILURE_PREFIX));
    expect(summary).toBe(`${FETCH_FAILURE_PREFIX} 1 of 1 candidates: ${PREFIX}=1`);
  });
});
