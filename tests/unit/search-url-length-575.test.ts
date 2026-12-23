import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #575 — a search result's URL had no length limit. Node 24 and 26 parse a long query of
 * parameters without `=` (`url.searchParams`) in time growing with the square of its length;
 * a 2 MB URL cost about 85 s, parsed five times per run, against a 300 s function limit.
 * What: Runs the daily pipeline with Tavily answering one 2 MB URL, one URL of exactly 2048
 * characters and one normal URL. The 2 MB result is dropped and counted (`droppedLongUrl`)
 * before any query parse, and never reaches the scorer or the recorded outcomes. Database and
 * search are stubbed; no network.
 * Test: `npx vitest run tests/unit/search-url-length-575.test.ts`.
 */

const NOW = new Date("2026-12-22T06:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-575" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({ returning: async () => [{ id: "run-575", status: "running", ...data }] }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          const rows = (): unknown[] => (fields && "name" in fields ? [{ name: "Claude Code" }, { name: "Cursor" }] : []);
          return {
            orderBy: () => Promise.resolve(rows()),
            limit: () => Promise.resolve([{ status: "running" }]),
            then: (resolve: (value: unknown[]) => void) => resolve(rows()),
          };
        },
      }),
    }),
  }),
}));

import { AutomatedIngestionService, SEARCH_URL_MAX_CHARS } from "../../lib/services/automated-ingestion.service";
import { TavilySearchService } from "../../lib/services/tavily-search.service";
import { RUN_SUMMARY_MSG } from "../../lib/services/ingestion-run-summary";
import { loggers } from "../../lib/logger";

const ON_TOPIC = "The release adds background agents, code review and a terminal mode for developers. ".repeat(8);
const result = (url: string, title: string) => ({
  title,
  url,
  content: ON_TOPIC,
  score: 0.9,
  published_date: new Date(NOW.getTime() - DAY_MS).toISOString(),
});

// The worst shape measured on #516: many query parameters without `=`.
const LONG_URL = "https://openai.com/index/cursor-agent?" + "a&".repeat(1024 * 1024);
const AT_LIMIT_BASE = "https://limit.example.com/story?q=";
const AT_LIMIT_URL = AT_LIMIT_BASE + "x".repeat(SEARCH_URL_MAX_CHARS - AT_LIMIT_BASE.length);
const NORMAL_URL = "https://normal.example.com/story";

function newService() {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = new TavilySearchService("test-key");
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  const batchAssess = vi.fn(async (items: Array<{ url: string }>) =>
    items.map(() => ({
      shouldIngest: false,
      qualityScore: 3,
      relevanceScore: 3,
      credibilityScore: 3,
      reasoning: "fixture",
      estimatedCost: 0,
    }))
  );
  internal._articleQualityService = { batchAssess };
  internal._articleIngestionService = { ingestArticle: vi.fn() };
  return { service, batchAssess };
}

describe("search-result URL length (#575)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("drops and counts a 2 MB URL before any query parse; a 2048-character URL is kept", async () => {
    expect(LONG_URL.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(AT_LIMIT_URL).toHaveLength(SEARCH_URL_MAX_CHARS);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
      if (!String(target).includes("tavily.com/search")) throw new Error(`unexpected fetch ${String(target)}`);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const results =
        body["time_range"] === "day"
          ? []
          : [
              result(LONG_URL, "Claude Code ships a terminal agent"),
              result(AT_LIMIT_URL, "Cursor ships background agents"),
              result(NORMAL_URL, "Claude Code adds code review"),
            ];
      return { ok: true, json: async () => ({ query: "q", results, response_time: 0.1 }) } as unknown as Response;
    });
    // Every `url.searchParams` read on a URL over the limit is the slow parse #575 removes.
    const longParses: number[] = [];
    const searchParams = Object.getOwnPropertyDescriptor(URL.prototype, "searchParams")!;
    vi.spyOn(URL.prototype, "searchParams", "get").mockImplementation(function (this: URL) {
      if (this.href.length > SEARCH_URL_MAX_CHARS) longParses.push(this.href.length);
      return searchParams.get!.call(this);
    });
    const warn = vi.spyOn(loggers.api, "warn");
    const { service, batchAssess } = newService();

    const run = await service.runDailyDiscovery({ days: 14 });

    const summary = warn.mock.calls.find((c) => c[0] === RUN_SUMMARY_MSG)?.[1] as Record<string, unknown>;
    expect(summary.droppedLongUrl).toBe(1);
    expect(longParses).toEqual([]);
    const scored = batchAssess.mock.calls.flatMap((c) => c[0].map((a) => a.url));
    expect(scored).not.toContain(LONG_URL);
    expect(scored).toEqual(expect.arrayContaining([NORMAL_URL, AT_LIMIT_URL]));
    expect(run.candidateOutcomes.some((o) => o.url === LONG_URL)).toBe(false);
    expect(warn).toHaveBeenCalledWith("[AutomatedIngestion] Search results dropped: URL too long", {
      count: summary.droppedLongUrl,
      maxChars: SEARCH_URL_MAX_CHARS,
    });
  });
});
