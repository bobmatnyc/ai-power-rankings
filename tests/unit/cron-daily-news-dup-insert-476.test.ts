/**
 * A duplicate source URL at insert must not fail the daily-news run (#476).
 *
 * Why: on 2026-11-30 11:32Z `GET /api/cron/daily-news` answered 500 after 46 s and
 * the run row ended `failed` with 0 ingested, because one candidate's insert threw
 * "Article with source URL ... already exists ... Duplicate prevention enforced."
 * That article had been ingested by the 06:00Z run the same day.
 * What: Drives the REAL GET handler and the REAL AutomatedIngestionService, with the
 * same boundary fakes as cron-daily-news-billing.test.ts. A DuplicateSourceUrlError
 * from the insert ends `completed` with a 200 and a `skipped_duplicate` outcome; any
 * other insert error still ends `failed` with a 500 and an `ingest_failed` outcome.
 * Test: `npx vitest run tests/unit/cron-daily-news-dup-insert-476.test.ts`. No
 * network, no database.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUN_COUNTS_OUTCOME } from "../../lib/services/run-counts-outcome";

const RUN_ID = "run-476-route";

const mocks = vi.hoisted(() => {
  const row: Record<string, unknown> = {};
  return {
    row,
    tavilySearch: vi.fn(),
    openRouterGenerate: vi.fn(),
    ingestArticle: vi.fn(),
    resetRow(): void {
      for (const key of Object.keys(row)) delete row[key];
      Object.assign(row, { status: "running", completedAt: null, errorLog: null });
    },
  };
});

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: RUN_ID }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            Object.assign(mocks.row, data);
            return [{ id: RUN_ID, ...mocks.row }];
          },
        }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: mocks.row["status"] }]),
          then: (resolve: (value: unknown[]) => void) => resolve([]),
        }),
      }),
    }),
  }),
}));

vi.mock("../../lib/services/tavily-search.service", () => ({
  TavilySearchService: class {
    isConfigured = (): boolean => true;
    searchAINews = mocks.tavilySearch;
  },
}));

vi.mock("../../lib/services/brave-search.service", () => ({
  BraveSearchService: class {
    isAvailable = (): boolean => false;
    searchAINews = vi.fn();
  },
}));

vi.mock("../../lib/services/openrouter.service", () => ({
  getOpenRouterService: () => ({ generate: mocks.openRouterGenerate }),
}));

vi.mock("../../lib/services/article-ingestion.service", () => ({
  ArticleIngestionService: class {
    ingestArticle = mocks.ingestArticle;
  },
}));

vi.mock("../../lib/cache/invalidation.service", () => ({
  invalidateArticleCache: vi.fn(async () => ({
    pathsRevalidated: [],
    tagsRevalidated: [],
    memoryCacheCleared: [],
    success: true,
  })),
}));

import { GET } from "../../app/api/cron/daily-news/route";
import { DuplicateSourceUrlError } from "../../lib/db/repositories/articles/source-url";

const SECRET = "cron-secret-fixture-value";
const originalCronSecret = process.env["CRON_SECRET"];
const originalWebhookUrl = process.env["ALERT_WEBHOOK_URL"];
const URL_ALREADY_INGESTED = "https://techcrunch.com/2026/11/23/agent-ships-release/";

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function cronRequest(): Request {
  return new Request("https://aipowerranking.com/api/cron/daily-news", {
    method: "GET",
    headers: { authorization: `Bearer ${SECRET}` },
  });
}

function discoveryResult() {
  return {
    title: "Coding agent ships background tasks",
    url: URL_ALREADY_INGESTED,
    description: "Discovery fixture.",
    source: "techcrunch.com",
    publishedDate: new Date().toISOString(),
    content: "A vendor shipped a coding agent release with background tasks and review. ".repeat(12),
    score: 0.9,
    discoveredVia: "recency" as const,
  };
}

function passingVerdict() {
  return {
    content: JSON.stringify({
      qualityScore: 9,
      relevanceScore: 9,
      credibilityScore: 9,
      reasoning: "A coding agent release",
      suggestedCategories: ["Product Launch"],
    }),
    metadata: { estimatedCost: 0.001 },
  };
}

interface RoutePayload {
  success: boolean;
  error?: string;
  data?: { status: string; errors: string[] };
}

function outcomes(): Array<{ outcome: string; reason?: string }> {
  return ((mocks.row["candidateOutcomes"] as Array<{ outcome: string }> | undefined) ?? []).filter(
    (o) => o.outcome !== RUN_COUNTS_OUTCOME
  );
}

describe("GET /api/cron/daily-news — duplicate source URL at insert (#476)", () => {
  beforeEach(() => {
    mocks.resetRow();
    mocks.tavilySearch.mockReset().mockResolvedValue([discoveryResult()]);
    mocks.openRouterGenerate.mockReset().mockResolvedValue(passingVerdict());
    mocks.ingestArticle.mockReset();
    process.env["CRON_SECRET"] = SECRET;
    delete process.env["ALERT_WEBHOOK_URL"];
  });

  afterEach(() => {
    restoreEnv("CRON_SECRET", originalCronSecret);
    restoreEnv("ALERT_WEBHOOK_URL", originalWebhookUrl);
  });

  it("answers 200 and completes the run with a skipped_duplicate outcome", async () => {
    mocks.ingestArticle.mockRejectedValue(new DuplicateSourceUrlError(URL_ALREADY_INGESTED, "a1"));

    const response = await GET(cronRequest());
    const payload = (await response.json()) as RoutePayload;

    expect(mocks.ingestArticle).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(payload.success).toBe(true);
    expect(payload.data?.status).toBe("completed");
    expect(payload.data?.errors).toEqual([]);
    expect(mocks.row["status"]).toBe("completed");
    expect(outcomes().map((o) => o.outcome)).toEqual(["skipped_duplicate"]);
  });

  it("still answers 500 and fails the run for any other insert error", async () => {
    mocks.ingestArticle.mockRejectedValue(new Error("duplicate key value violates unique constraint"));

    const response = await GET(cronRequest());
    const payload = (await response.json()) as RoutePayload;

    expect(response.status).toBe(500);
    expect(payload.success).toBe(false);
    expect(payload.data?.status).toBe("failed");
    expect(payload.error).toBe(
      `Failed to ingest ${URL_ALREADY_INGESTED}: duplicate key value violates unique constraint`
    );
    expect(mocks.row["status"]).toBe("failed");
    expect(outcomes().map((o) => o.outcome)).toEqual(["ingest_failed"]);
  });
});
