import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #596 — on 2026-12-26 and 12-28 Tavily answered 433 and Brave 429, and the run was stored as
 * `completed` with 0 errors, so no alert fired.
 * What: The real cron route, pipeline, search clients and feed reader over a fake DNS, `fetch` and
 * database. Reads the result where its readers do: the HTTP answer, the run row, the Run summary
 * line, and the gap detector's verdict on that row.
 * Test: `npx vitest run tests/unit/search-failure-status-596.test.ts`. No network, no database.
 */

vi.unmock("../../lib/services/feed-discovery");
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.215.14", family: 4 }] }));

const mocks = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  ingestArticle: vi.fn(async (_input: { input: string }) => ({ id: "a1" })),
}));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-596" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            Object.assign(mocks.row, data);
            return [{ id: "run-596", ...mocks.row }];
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
vi.mock("../../lib/services/article-ingestion.service", () => ({
  ArticleIngestionService: class {
    ingestArticle = mocks.ingestArticle;
    probePageDate = async () => null;
  },
}));
vi.mock("../../lib/services/article-quality.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/services/article-quality.service")>()),
  ArticleQualityService: class {
    batchAssess = async (items: unknown[]) =>
      items.map(() => ({
        shouldIngest: true, qualityScore: 9, relevanceScore: 9, credibilityScore: 9, reasoning: "r", estimatedCost: 0,
      }));
  },
}));
vi.mock("../../lib/cache/invalidation.service", () => ({
  invalidateArticleCache: async () => ({
    pathsRevalidated: [], tagsRevalidated: [], memoryCacheCleared: [], success: true,
  }),
}));

import { GET } from "../../app/api/cron/daily-news/route";
import { DISCOVERY_FEEDS } from "../../lib/services/feed-discovery";
import { RUN_SUMMARY_MSG } from "../../lib/services/ingestion-run-summary";
import { loggers } from "../../lib/logger";
import { evaluateIngestionRuns } from "../../scripts/check-ingestion-gap.mjs";

// Fake keys, joined at run time so a secret scanner does not read them as real ones.
const TAVILY_KEY = ["tvly", "fixture", "1"].join("-");
const BRAVE_KEY = ["brave", "fixture", "1"].join("-");
const BODY = "The coding agent release adds background tasks and code review for developers. ".repeat(6);
const FEED_URL = "https://blog.github.com/ai-and-ml/copilot-cli-update/";
const ARTICLE_URL = "https://news.example/cursor-ships";
const FEED_XML =
  `<rss version="2.0"><channel><item><title>GitHub Copilot CLI adds plans</title><link>${FEED_URL}</link>` +
  `<pubDate>${new Date(Date.now() - 3_600_000).toUTCString()}</pubDate><description>${BODY}</description></item></channel></rss>`;

type Answer = [status: number, body: unknown];
const TAVILY_433: Answer = [
  433,
  { detail: { error: `This request exceeds the pay-as-you-go limit. Key ${TAVILY_KEY}, see https://app.tavily.com/billing?k=1` } },
];
const BRAVE_QUOTA: Answer = [429, { error: { detail: `Request quota limit exceeded for plan ${BRAVE_KEY}` } }];
const BRAVE_RATE: Answer = [429, { error: { detail: "Request rate limit exceeded for plan" } }];
const EMPTY_TAVILY: Answer = [200, { results: [] }];

/** Runs the cron route once; the last Brave answer repeats. */
async function runCron(answers: { tavily: Answer; brave: Answer[]; feedXml?: string }) {
  const calls = { tavily: 0, brave: 0 };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    let answer: Answer;
    if (url.startsWith("https://api.tavily.com/search")) {
      calls.tavily++;
      answer = answers.tavily;
    } else if (url.startsWith("https://api.search.brave.com/")) {
      answer = answers.brave[Math.min(calls.brave++, answers.brave.length - 1)]!;
    } else if (DISCOVERY_FEEDS.some((feed) => feed.url === url)) {
      const body = url === DISCOVERY_FEEDS.find((feed) => feed.name === "github")?.url ? answers.feedXml : undefined;
      return new Response(body ?? '<rss version="2.0"><channel></channel></rss>');
    } else if (url.includes(ARTICLE_URL)) {
      // Read directly, or through Jina when that client is configured.
      return new Response(`<html><body><article><p>${BODY}</p></article></body></html>`);
    } else {
      throw new Error(`unexpected fetch ${url}`);
    }
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  });
  const logged = (["error", "warn"] as const).map((level) => vi.spyOn(loggers.api, level));
  const response = await GET(
    new Request("https://site.example/api/cron/daily-news", { headers: { authorization: "Bearer fixture-secret" } })
  );
  const lines = logged.flatMap((spy) => spy.mock.calls as unknown[][]);
  const payload = await response.json();
  const { status, errorLog, articlesIngested } = mocks.row;
  const verdict = evaluateIngestionRuns([
    { started_at: new Date(), status: status as string, articles_ingested: articlesIngested as number, error_log: errorLog },
  ]);
  return {
    http: response.status,
    row: mocks.row,
    errorLog: (errorLog ?? []) as string[],
    summary: lines.find((line) => line[0] === RUN_SUMMARY_MSG)?.[1] as Record<string, unknown>,
    verdict,
    calls,
    recorded: JSON.stringify([payload, mocks.row, lines]),
  };
}

beforeEach(() => {
  for (const key of Object.keys(mocks.row)) delete mocks.row[key];
  mocks.ingestArticle.mockClear();
  vi.stubEnv("CRON_SECRET", "fixture-secret");
  vi.stubEnv("ALERT_WEBHOOK_URL", "");
  vi.stubEnv("TAVILY_API_KEY", TAVILY_KEY);
  vi.stubEnv("BRAVE_SEARCH_API_KEY", BRAVE_KEY);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const BOTH_FAILED = [
  { provider: "tavily", status: 433 },
  { provider: "brave", status: 429 },
];

describe("run status when search providers fail (#596)", () => {
  it("every provider fails (Tavily 433, Brave 429): the run is failed, named, and alerted", async () => {
    const run = await runCron({ tavily: TAVILY_433, brave: [BRAVE_QUOTA, BRAVE_RATE] });

    expect(run.row.status).toBe("failed");
    expect(run.http).toBe(500);
    expect(run.errorLog).toHaveLength(1);
    expect(run.errorLog[0]).toMatch(
      /^Pipeline error: All search providers failed: tavily: Tavily API error: 433 .*pay-as-you-go limit.* \| brave: Brave Search API error: 429 .*quota limit exceeded/
    );
    expect(run.summary).toMatchObject({
      status: "failed", cause: "all_search_failed", errorCount: 1, discovered: 0, searchProviderFailures: BOTH_FAILED,
    });
    expect(run.verdict.exitCode).toBe(1);
    expect(run.verdict.lines[0]).toContain("ALERT[RUN_FAILED]");
    // The same calls as before the fix: Tavily recency and primary, Brave's two queries.
    expect(run.calls).toEqual({ tavily: 2, brave: 2 });
    for (const secret of [TAVILY_KEY, BRAVE_KEY, "app.tavily.com"]) expect(run.recorded).not.toContain(secret);
  });

  it("every provider fails but a feed has an article: it is ingested and the run is still failed", async () => {
    const run = await runCron({ tavily: TAVILY_433, brave: [BRAVE_QUOTA, BRAVE_RATE], feedXml: FEED_XML });

    expect(mocks.ingestArticle.mock.calls.map(([call]) => call.input)).toEqual([FEED_URL]);
    expect(run.row).toMatchObject({ status: "failed", articlesIngested: 1, ingestedArticleIds: ["a1"] });
    expect(run.http).toBe(500);
    expect(run.summary).toMatchObject({ cause: "all_search_failed", added: 1, searchProviderFailures: BOTH_FAILED });
    expect(run.verdict.lines[0]).toContain("ALERT[RUN_FAILED]");
  });

  it("Tavily fails and Brave answers: the article is ingested, the run completes, the failure shows", async () => {
    const result = {
      title: "Cursor ships a coding agent release", url: ARTICLE_URL, description: BODY, page_age: new Date().toISOString(),
    };
    // Brave's second query is refused too: one answered query is an answer.
    const run = await runCron({ tavily: TAVILY_433, brave: [[200, { web: { results: [result] } }], BRAVE_RATE] });

    expect(mocks.ingestArticle.mock.calls.map(([call]) => call.input)).toEqual([ARTICLE_URL]);
    expect(run.summary).toMatchObject({
      status: "completed", cause: "search_provider_failed", added: 1, errorCount: 1,
      searchProviderFailures: [BOTH_FAILED[0]],
    });
    expect(run.row).toMatchObject({ status: "completed", articlesIngested: 1 });
    expect(run.http).toBe(200);
    expect(run.errorLog.join("\n")).toMatch(/Search provider failed, another answered: tavily: Tavily API error: 433/);
    expect(run.recorded).not.toContain(TAVILY_KEY);
    expect(run.verdict.exitCode).toBe(0);
  });

  it("search is healthy and finds nothing: the run completes with no error", async () => {
    const run = await runCron({ tavily: EMPTY_TAVILY, brave: [BRAVE_QUOTA] });

    expect(run.row).toMatchObject({ status: "completed", articlesDiscovered: 0 });
    expect(run.http).toBe(200);
    expect(run.errorLog).toEqual([]);
    expect(run.summary).toMatchObject({ status: "completed", cause: null, errorCount: 0 });
    expect(run.summary).not.toHaveProperty("searchProviderFailures");
    expect(run.calls).toEqual({ tavily: 3, brave: 0 });
    expect(run.verdict.exitCode).toBe(0);
  });

  it("Tavily fails and Brave answers with nothing: a zero-result day, with the failure shown", async () => {
    const run = await runCron({ tavily: TAVILY_433, brave: [[200, {}]] });

    expect(run.row.status).toBe("completed");
    expect(run.summary).toMatchObject({
      cause: "search_provider_failed", errorCount: 1, discovered: 0, searchProviderFailures: [BOTH_FAILED[0]],
    });
  });
});
