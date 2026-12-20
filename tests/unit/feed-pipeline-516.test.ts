import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #516 — feed items join the daily run beside the searches. Neither source may fail the other,
 * and a feed item must meet every later check a search result meets.
 * What: The whole pipeline with the real feed stage over a fake DNS and `fetch`, stubbed search,
 * assessor and insert services, and a fake database. Covers the later checks, the one-article merge,
 * feed and search outages, and the counts in the Run summary and the run row.
 * Test: `npx vitest run tests/unit/feed-pipeline-516.test.ts`. No network, no database, no paid call.
 */

vi.unmock("../../lib/services/feed-discovery");
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.215.14", family: 4 }] }));

vi.mock("../../lib/cache/invalidation.service", () => ({
  invalidateArticleCache: vi.fn(async () => ({
    pathsRevalidated: [], tagsRevalidated: [], memoryCacheCleared: [], success: true,
  })),
}));

const db = vi.hoisted(() => ({
  rejected: [] as string[],
  storedUrls: [] as string[],
  setPayloads: [] as Array<Record<string, unknown>>,
  poisonScope: false,
}));
vi.mock("../../lib/services/candidate-prefilter", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/services/candidate-prefilter")>();
  return {
    ...real,
    buildFeedScopeRule: (names: readonly string[]) => {
      if (db.poisonScope) throw new TypeError("scope fault");
      return real.buildFeedScopeRule(names);
    },
  };
});
vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-516-feed" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            db.setPayloads.push(data);
            return [{ id: "run-516-feed", status: "running", ...data }];
          },
        }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: "running" }]),
          then: (resolve: (value: unknown[]) => void) => {
            const keys = Object.keys(fields ?? {}).join();
            if (keys === "sourceUrl") return resolve(db.storedUrls.map((sourceUrl) => ({ sourceUrl })));
            if (!keys.includes("candidateOutcomes")) return resolve([]);
            const candidateOutcomes = db.rejected.map((url) => ({ url, outcome: "quality_rejected" }));
            return resolve([{ createdAt: new Date(), candidateOutcomes }]);
          },
        }),
      }),
    }),
  }),
}));

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { DISCOVERY_FEEDS } from "../../lib/services/feed-discovery";
import { RUN_SUMMARY_MSG } from "../../lib/services/ingestion-run-summary";
import { loggers } from "../../lib/logger";
import { GET } from "../../app/api/cron/daily-news/route";
import { invalidateArticleCache } from "../../lib/cache/invalidation.service";
import { evaluateIngestionRuns, formatDiscoveryPassesLine } from "../../scripts/check-ingestion-gap.mjs";

const HOUR = 3_600_000;
const BODY = "The coding agent release adds background tasks and code review for developers. ".repeat(6);
const rss = (...items: Array<[title: string, link: string]>): string =>
  `<rss version="2.0"><channel>${items
    .map(
      ([title, link]) =>
        `<item><title>${title}</title><link>${link}</link><pubDate>${new Date(Date.now() - HOUR).toUTCString()}</pubDate><description>${BODY}</description></item>`
    )
    .join("")}</channel></rss>`;

const FEED_URL = "https://blog.github.com/ai-and-ml/copilot-cli-update/";
const FEED_ITEM: [string, string] = ["GitHub Copilot CLI adds MARKER plans", FEED_URL];
const SEARCH_URL = "https://news.example/cursor-ships";

function searchResult(url: string, title = "Cursor ships a coding agent release", ageDays = 0) {
  return {
    title,
    url,
    description: "fixture",
    source: new URL(url).hostname,
    publishedDate: new Date(Date.now() - ageDays * 24 * HOUR - HOUR).toISOString(),
    content: BODY,
    score: 0.9,
    discoveredVia: "window" as const,
  };
}

/** Every feed answers an empty channel except the bodies given by feed name; `null` is a 500. */
function stubFeeds(bodies: Record<string, string | null>, others: string | null = rss()) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const feed = DISCOVERY_FEEDS.find((f) => f.url === String(input));
    if (!feed) throw new Error(`unexpected fetch ${String(input)}`);
    const body = feed.name in bodies ? bodies[feed.name] : others;
    return body === null ? new Response("", { status: 500 }) : new Response(body);
  });
}

function setup(search: ReturnType<typeof searchResult>[] | Error, options: { brave?: boolean; pass?: boolean } = {}) {
  const service = new AutomatedIngestionService();
  const batchAssess = vi.fn(async (items: Array<{ url: string }>) =>
    items.map(() => ({
      shouldIngest: options.pass ?? false,
      qualityScore: 5,
      relevanceScore: 5,
      credibilityScore: 5,
      reasoning: "r",
      estimatedCost: 0,
    }))
  );
  const ingestArticle = vi.fn<(input: { input: string; metadata: { discoverySource: string } }) => Promise<{ id: string }>>(
    async () => ({ id: "a1" })
  );
  const pageDates: Record<string, string> = {};
  const brave = vi.fn(async () => [searchResult("https://brave.example/cursor-news", "Cursor news from Brave for coding")]);
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = {
    isConfigured: () => true,
    searchAINews: async (o: { onPass: (pass: string, n: number | null, r?: object) => void }) => {
      o.onPass("primary", search instanceof Error ? null : search.length, search instanceof Error ? {} : { results: search });
      if (search instanceof Error) throw search;
      return search;
    },
  };
  internal._braveSearchService = { isAvailable: () => options.brave ?? false, searchAINews: brave };
  internal._articleQualityService = { batchAssess };
  internal._articleIngestionService = {
    ingestArticle,
    probePageDate: async (url: string) => (pageDates[url] ? { value: pageDates[url], strength: "structured" } : null),
  };
  const assessed = () => batchAssess.mock.calls.flatMap(([items]) => items.map((a) => a.url)).sort();
  return { service, ingestArticle, brave, pageDates, assessed };
}

const outcomes = (r: { candidateOutcomes: Array<{ url: string; outcome: string }> }, url: string) =>
  r.candidateOutcomes.filter((o) => o.url === url).map((o) => o.outcome);
const summary = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls.find((c) => c[0] === RUN_SUMMARY_MSG)?.[1] as Record<string, unknown>;

beforeEach(() => {
  db.rejected.length = 0;
  db.storedUrls.length = 0;
  db.setPayloads.length = 0;
  db.poisonScope = false;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("feed items in the daily run (#516)", () => {
  it("a feed item is assessed beside the search results and counted as its own pass", async () => {
    stubFeeds({ github: rss(FEED_ITEM, ["MARKER office move", "https://blog.github.com/news/office/"]), zed: null });
    const warn = vi.spyOn(loggers.api, "warn");
    const { service, assessed } = setup([searchResult(SEARCH_URL)]);

    const result = await service.runDailyDiscovery({ days: 7 });

    expect(result.status).toBe("completed");
    expect(assessed()).toEqual([FEED_URL, SEARCH_URL]);
    const line = summary(warn) as {
      a2Denominator: number;
      passes: Record<string, Record<string, number>>;
      feeds: Record<string, Record<string, unknown>>;
    };
    expect(line.passes.feed).toMatchObject({
      results: 1, discovered: 1, a2Denominator: 1, vendorDomain: 1, namesTrackedTool: 1, assessed: 1, rejected: 1,
    });
    // A2 without the feed pass is the total minus the feed pass.
    expect(line.a2Denominator - line.passes.feed.a2Denominator).toBe(line.passes.primary.a2Denominator);
    expect(line.feeds.github).toMatchObject({ status: "ok", items: 2, read: 2, offTopic: 1, entered: 1 });
    expect(line.feeds.zed).toMatchObject({ status: "http_500", items: 0 });
    expect(Object.keys(line.feeds)).toHaveLength(10);
    expect(JSON.stringify([line.passes, line.feeds])).not.toMatch(/MARKER|https?:/);

    expect(result.persistedRunCounts).toMatchObject({ discoveryPasses: { primary: 1, feed: 1 }, feeds: line.feeds });
    expect(formatDiscoveryPassesLine(db.setPayloads.at(-1)?.candidateOutcomes)).toBe(
      "DISCOVERY_PASSES recency=n/a primary=1 vendor=n/a brave=n/a feed=1"
    );
  });

  it("a remembered rejection under github.blog stops the blog.github.com feed item before assessment", async () => {
    stubFeeds({ github: rss(FEED_ITEM) });
    db.rejected.push("https://github.blog/ai-and-ml/copilot-cli-update/");
    const { service, assessed } = setup([searchResult(SEARCH_URL)]);
    const result = await service.runDailyDiscovery({ days: 7 });
    expect(outcomes(result, FEED_URL)).toEqual(["skipped_previously_rejected"]);
    expect(assessed()).toEqual([SEARCH_URL]);
  });

  it("the page-date gate drops a feed item whose page is old", async () => {
    stubFeeds({ github: rss(FEED_ITEM) });
    const { service, assessed, pageDates } = setup([searchResult(SEARCH_URL)]);
    pageDates[FEED_URL] = "2025-01-01T00:00:00.000Z";
    const result = await service.runDailyDiscovery({ days: 7 });
    expect(outcomes(result, FEED_URL)).toEqual(["skipped_stale"]);
    expect(assessed()).toEqual([SEARCH_URL]);
  });

  it("one candidate remains for one article: the search copy when its pass keeps it, else the feed copy", async () => {
    stubFeeds({ github: rss(FEED_ITEM) });
    const copy = "https://github.blog/ai-and-ml/copilot-cli-update/";
    const kept = setup([searchResult(copy, "Plans and more")], { pass: true });
    await kept.service.runDailyDiscovery({ days: 7 });
    expect(kept.assessed()).toEqual([copy]);
    expect(kept.ingestArticle.mock.calls[0][0].metadata.discoverySource).toBe("tavily");

    const stale = setup([searchResult(copy, "Plans and more", 60)], { pass: true });
    const result = await stale.service.runDailyDiscovery({ days: 7 });
    expect(stale.assessed()).toEqual([FEED_URL]);
    expect(outcomes(result, copy)).toEqual([]);
    expect(stale.ingestArticle.mock.calls[0][0].metadata.discoverySource).toBe("vendor_feed");
  });
});

describe("failures stay apart (#516 AC2)", () => {
  it("every feed failing leaves the run completed, its candidates unchanged, and Brave unused", async () => {
    stubFeeds({}, null);
    const { service, assessed, brave } = setup([searchResult(SEARCH_URL)], { brave: true });
    const result = await service.runDailyDiscovery({ days: 7 });
    expect(result).toMatchObject({ status: "completed", errors: [], articlesDiscovered: 1 });
    expect(assessed()).toEqual([SEARCH_URL]);
    expect(brave).not.toHaveBeenCalled();
    expect(result.persistedRunCounts?.passes?.feed).toMatchObject({ results: null });
    expect(result.persistedRunCounts?.discoveryPasses).toEqual({ primary: 1 });
  });

  it("error arm: a fault while choosing feed items leaves the search results alone", async () => {
    stubFeeds({ github: rss(FEED_ITEM) });
    db.poisonScope = true;
    const { service, assessed } = setup([searchResult(SEARCH_URL)]);
    const result = await service.runDailyDiscovery({ days: 7 });
    expect(result).toMatchObject({ status: "completed", errors: [] });
    expect(assessed()).toEqual([SEARCH_URL]);
  });

  it("a Tavily failure with Brave answering keeps the feed items too", async () => {
    stubFeeds({ github: rss(FEED_ITEM) });
    const { service, assessed, brave } = setup(new Error("Tavily down"), { brave: true });
    const result = await service.runDailyDiscovery({ days: 7 });
    expect(brave).toHaveBeenCalledTimes(1);
    expect(assessed()).toEqual([FEED_URL, "https://brave.example/cursor-news"]);
    expect(result.status).toBe("completed");
  });

  it("every search failing still processes the feed items, and the run reports the outage", async () => {
    stubFeeds({ github: rss(FEED_ITEM) });
    const passing = setup(new Error("Tavily down"), { pass: true });
    const stored = await passing.service.runDailyDiscovery({ days: 7 });
    expect(passing.ingestArticle).toHaveBeenCalledTimes(1);
    // Failed although an article was stored; the article stays counted on the run.
    expect(stored).toMatchObject({ status: "failed", articlesIngested: 1, ingestedArticleIds: ["a1"] });
    expect(stored.errors[0]).toContain("All search providers failed");

    // Also on an early return, which builds its result with no errors.
    db.rejected.push(FEED_URL);
    const none = await setup(new Error("Tavily down")).service.runDailyDiscovery({ days: 7 });
    expect(none.status).toBe("failed");
    expect(none.errors[0]).toContain("All search providers failed");
  });

  it("a search outage with a stored feed article: the cron answers 500, refreshes the site, and the gap detector alerts", async () => {
    stubFeeds({ github: rss(FEED_ITEM) });
    const { service, ingestArticle } = setup(new Error("Tavily down"), { pass: true });
    const run = service.runDailyDiscovery.bind(service);
    vi.spyOn(AutomatedIngestionService.prototype, "runDailyDiscovery").mockImplementation((o) => run(o));
    vi.stubEnv("CRON_SECRET", "fixture-secret");
    vi.stubEnv("ALERT_WEBHOOK_URL", "");
    vi.mocked(invalidateArticleCache).mockClear();

    const response = await GET(
      new Request("https://site.example/api/cron/daily-news", { headers: { authorization: "Bearer fixture-secret" } })
    );

    expect(ingestArticle).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ success: false, data: { status: "failed", articlesIngested: 1 } });
    expect(invalidateArticleCache).toHaveBeenCalledTimes(1);

    const row = db.setPayloads.at(-1) as Record<string, unknown>;
    const verdict = evaluateIngestionRuns([
      {
        started_at: new Date(),
        status: row.status,
        articles_ingested: row.articlesIngested,
        error_log: row.errorLog,
      },
    ]);
    expect(verdict.exitCode).toBe(1);
    expect(verdict.lines.join("\n")).toContain("ALERT[RUN_FAILED]");
  });

  it("a feed article stored by a failed run is not inserted again by the next run", async () => {
    stubFeeds({ github: rss(FEED_ITEM) });
    db.storedUrls.push(FEED_URL); // the article row carries no run status
    const { service, ingestArticle, assessed } = setup([searchResult(SEARCH_URL)], { pass: true });
    const result = await service.runDailyDiscovery({ days: 7 });
    expect(outcomes(result, FEED_URL)).toEqual(["skipped_duplicate"]);
    expect(assessed()).toEqual([SEARCH_URL]);
    expect(ingestArticle.mock.calls.map(([call]) => call.input)).toEqual([SEARCH_URL]);
  });

  it.each([
    ["with every search failing", true],
    ["with the searches healthy", false],
  ])("a pipeline exception after an insert ends failed, %s", async (_label, outage) => {
    stubFeeds({ github: rss(FEED_ITEM) });
    const { service } = setup(outage ? new Error("Tavily down") : [searchResult(SEARCH_URL)], { pass: true });
    const info = loggers.api.info.bind(loggers.api);
    vi.spyOn(loggers.api, "info").mockImplementation((message: string, ...rest: unknown[]) => {
      if (message.includes("Daily discovery completed")) throw new Error("late fault");
      return (info as (...args: unknown[]) => void)(message, ...rest);
    });
    const result = await service.runDailyDiscovery({ days: 7 });
    expect(result.status).toBe("failed");
    expect(result.articlesIngested).toBe(outage ? 1 : 2);
    expect(result.errors.join()).toContain("late fault");
  });

  it("every search failing with no feed item fails the run as before", async () => {
    stubFeeds({}, null);
    const result = await setup(new Error("Tavily down")).service.runDailyDiscovery({ days: 7 });
    expect(result.status).toBe("failed");
    expect(result.errors).toEqual([expect.stringMatching(/^Pipeline error: All search providers failed: tavily: Tavily down/)]);
  });
});
