import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #516 A5 — on 2026-12-19, 5 of the 6 candidates that passed the quality LLM were old
 * vendor pages (2025-08 to 2026-07) refused at insert, after the analysis call, because the
 * page's own date was read only there. Later runs met them again as locale and query variants.
 * What: The page date is read before any extract or LLM call. A structured page date outside
 * the window rejects the candidate, records it for the rejected-URL memory, and frees its slot.
 * The HTML read for it is reused at insert, not fetched again. An unreadable page keeps today's
 * path. Paid calls per run (search, extract, quality LLM, analysis LLM) are counted.
 * Test: `npx vitest run tests/unit/page-date-gate-516.test.ts`.
 */

const db = vi.hoisted(() => ({ priorRuns: [] as Array<{ createdAt: Date; candidateOutcomes: unknown }> }));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-516-pd" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({ returning: async () => [{ id: "run-516-pd", status: "running", ...data }] }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: "running" }]),
          then: (resolve: (value: unknown[]) => void) =>
            resolve(Object.keys(fields ?? {}).includes("candidateOutcomes") ? db.priorRuns : []),
        }),
      }),
    }),
  }),
}));

// The probe resolves each host before it contacts it; `.example` hosts have no address.
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.215.14", family: 4 }] }));

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { ContentExtractor } from "../../lib/services/article-ingestion.service";
import { gateStalePages } from "../../lib/services/page-date-gate";
import { PageHtmlCache } from "../../lib/services/page-html-cache";
import {
  PAGE_DATE_UNAVAILABLE,
  stalePageDate,
  type PageDateSignal,
} from "../../lib/services/page-published-date";

const NOW = Date.UTC(2026, 11, 19, 6, 0, 0);
const DAY = 86_400_000;
const structured = (iso: string): PageDateSignal => ({ value: iso, strength: "structured" });

describe("stalePageDate", () => {
  it.each([
    ["structured, outside the window", structured("2026-01-30T00:00:00.000Z"), "2026-01-30T00:00:00.000Z"],
    ["structured, inside the window", structured("2026-12-10T00:00:00.000Z"), null],
    ["structured, in the future", structured("2027-03-01T00:00:00.000Z"), null],
    ["time element only, outside the window", { value: "2026-01-30T00:00:00.000Z", strength: "time_element" } as PageDateSignal, null],
    ["page names no date", null, null],
    ["page unreadable", PAGE_DATE_UNAVAILABLE, null],
  ])("%s", (_label, signal, expected) => {
    expect(stalePageDate(signal, NOW, 14)).toBe(expected);
  });
});

describe("gateStalePages", () => {
  const items = ["a", "b", "c", "d", "e"].map((id) => ({ url: `https://x.example/${id}` }));
  const staleUrls = new Set(["https://x.example/a", "https://x.example/c"]);
  const probe = vi.fn(async (url: string): Promise<PageDateSignal> =>
    staleUrls.has(url) ? structured("2025-08-07T00:00:00.000Z") : structured("2026-12-18T00:00:00.000Z")
  );

  beforeEach(() => probe.mockClear());

  it("drops stale pages and refills the cap from later candidates", async () => {
    const out = await gateStalePages(items, { cap: 2, windowDays: 14, nowMs: NOW, probe, concurrency: 2 });
    expect(out.kept.map((i) => i.url)).toEqual(["https://x.example/b", "https://x.example/d"]);
    expect(out.stale.map((s) => [s.item.url, s.pageDate])).toEqual([
      ["https://x.example/a", "2025-08-07T00:00:00.000Z"],
      ["https://x.example/c", "2025-08-07T00:00:00.000Z"],
    ]);
    expect(probe).toHaveBeenCalledTimes(4); // e is never probed: the cap was reached
  });

  // Fail open: an unreadable page or a throwing probe keeps the candidate and is counted.
  it("keeps a page whose probe throws or says unreadable, and counts it", async () => {
    const flaky = vi.fn(async (url: string): Promise<PageDateSignal> => {
      if (url.endsWith("/a")) throw new Error("socket hang up");
      return PAGE_DATE_UNAVAILABLE;
    });
    const out = await gateStalePages(items.slice(0, 2), { cap: 5, windowDays: 14, nowMs: NOW, probe: flaky });
    expect(out.kept).toHaveLength(2);
    expect(out.stale).toEqual([]);
    expect(out.unreadable).toBe(2);
  });

  it("keeps the rest unprobed once the time budget is spent", async () => {
    let t = 0;
    const out = await gateStalePages(items, {
      cap: 5,
      windowDays: 14,
      nowMs: NOW,
      probe,
      concurrency: 1,
      stopAfterMs: 1,
      clock: () => (t += 10),
    });
    expect(out.unprobed).toBeGreaterThan(0);
    expect(out.kept.length + out.stale.length).toBe(5);
  });
});

describe("page HTML is fetched once for the date check and the insert read", () => {
  const ARTICLE =
    '<html><head><meta property="article:published_time" content="2026-12-10T00:00:00Z"></head><body><article>' +
    "<p>The vendor shipped a new coding agent release with background tasks, review and a terminal mode today.</p>".repeat(4) +
    "</article></body></html>";

  afterEach(() => vi.restoreAllMocks());

  it("serves the probed page to extractFromUrl without a second fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(ARTICLE));
    const extractor = new ContentExtractor();

    const signal = await extractor.probePageDate("https://vendor.example/post");
    const extracted = await extractor.extractFromUrl("https://vendor.example/post");

    expect(signal).toEqual({ value: "2026-12-10T00:00:00.000Z", strength: "structured" });
    expect(extracted.content).toContain("coding agent");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("returns unavailable, never throws, when the page cannot be fetched", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    await expect(new ContentExtractor().probePageDate("https://vendor.example/x")).resolves.toBe(PAGE_DATE_UNAVAILABLE);
  });

  it("PageHtmlCache serves a page once, and not after its time to live", () => {
    const cache = new PageHtmlCache();
    cache.put("u", "<html/>", 0);
    expect(cache.take("u", 1)).toBe("<html/>");
    expect(cache.take("u", 2)).toBeUndefined();
    cache.put("v", "<html/>", 0);
    expect(cache.take("v", 11 * 60 * 1000)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

const STALE_URL = "https://openai.com/index/introducing-the-codex-app";
const STALE_VARIANT = "https://openai.com/es-419/index/introducing-the-codex-app?src=release";
const FRESH_URL = "https://a.example/news/coding-agent-ships";
const HOUR = 3_600_000;

function candidate(url: string, title = "Vendor ships a coding agent release") {
  return {
    title,
    url,
    description: "fixture",
    source: new URL(url).hostname,
    publishedDate: new Date(Date.now() - HOUR).toISOString(),
    content: `${title}. ${"An AI coding tool shipped a new release with agent features. ".repeat(12)}`,
    score: 0.9,
    discoveredVia: "window" as const,
  };
}

/** Counts every paid call: searches, extracts, quality LLM items, analysis LLM calls. */
function setup(results: ReturnType<typeof candidate>[], probePageDate?: (url: string) => Promise<PageDateSignal>) {
  const service = new AutomatedIngestionService();
  const calls = { search: 0, extract: 0, qualityItems: 0, analysis: 0 };
  const batchAssess = vi.fn(async (items: Array<{ url: string }>) => {
    calls.qualityItems += items.length;
    return items.map(() => ({
      shouldIngest: true,
      qualityScore: 9,
      relevanceScore: 9,
      credibilityScore: 9,
      reasoning: "on-topic",
      estimatedCost: 0,
    }));
  });
  const ingestArticle = vi.fn(async () => {
    calls.analysis++;
    return { id: "a1" };
  });
  const probe = probePageDate ? vi.fn(probePageDate) : undefined;
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = {
    isConfigured: () => true,
    searchAINews: vi.fn(async () => {
      calls.search++;
      return results;
    }),
  };
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  internal._articleQualityService = { batchAssess };
  internal._articleIngestionService = { ingestArticle, ...(probe ? { probePageDate: probe } : {}) };
  return { service, calls, batchAssess, probe };
}

describe("page-date check in the daily pipeline (#516)", () => {
  beforeEach(() => {
    db.priorRuns.length = 0;
  });

  it("rejects a stale page before the quality LLM, records it, and counts it before assessment", async () => {
    const { service, calls, probe } = setup(
      [candidate(STALE_URL, "Presenting the Codex desktop app for developers"), candidate(FRESH_URL, "Quasar editor adds pair programming mode")],
      async (url) => (url === STALE_URL ? structured("2026-01-30T00:00:00.000Z") : structured(new Date(Date.now() - DAY).toISOString()))
    );

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(probe).toHaveBeenCalledTimes(2);
    expect(calls.qualityItems).toBe(1);
    expect(calls.analysis).toBe(1);
    const stale = result.candidateOutcomes.find((o) => o.url === STALE_URL);
    expect(stale?.outcome).toBe("skipped_stale");
    expect(stale?.reason).toContain("stale_article_date");
    expect(result.articlesSkippedStale).toBe(1);
    expect(result.persistedRunCounts?.intake).toMatchObject({ staleBeforeAssessment: 1, staleAtInsert: 0 });
  });

  it("attributes the early stale count to the pass that returned the page", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_target, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const results = body["time_range"] === "day" ? [] : [{
        title: "Presenting the Codex desktop app for developers",
        url: STALE_URL,
        content: candidate(STALE_URL).content,
        score: 0.9,
        published_date: new Date(Date.now() - HOUR).toISOString(),
      }];
      return { ok: true, json: async () => ({ query: "q", results, response_time: 0.1 }) } as unknown as Response;
    });
    const { service } = setup([], async () => structured("2026-01-30T00:00:00.000Z"));
    const internal = service as unknown as Record<string, unknown>;
    const { TavilySearchService } = await import("../../lib/services/tavily-search.service");
    internal._tavilySearchService = new TavilySearchService("test-key");

    const result = await service.runDailyDiscovery({ days: 14 });
    vi.restoreAllMocks();

    const passes = result.persistedRunCounts?.passes;
    expect(passes?.primary?.staleBeforeAssessment).toBe(1);
    expect(passes?.recency?.staleBeforeAssessment).toBe(0);
    expect(passes?.primary?.staleAtInsert).toBe(0);
  });

  it("skips a later variant of the stale page from memory, without a probe, a fetch or an LLM call", async () => {
    const first = setup([candidate(STALE_URL)], async () => structured("2026-01-30T00:00:00.000Z"));
    const run1 = await first.service.runDailyDiscovery({ days: 14 });
    db.priorRuns.push({ createdAt: new Date(), candidateOutcomes: run1.candidateOutcomes });

    const second = setup([candidate(STALE_VARIANT)], async () => structured("2026-01-30T00:00:00.000Z"));
    const run2 = await second.service.runDailyDiscovery({ days: 14 });

    expect(second.probe).not.toHaveBeenCalled();
    expect(second.calls.qualityItems).toBe(0);
    expect(run2.candidateOutcomes.find((o) => o.url === STALE_VARIANT)?.outcome).toBe("skipped_previously_rejected");
    expect(run2.persistedRunCounts?.intake).toMatchObject({ previouslyRejectedStale: 1, rememberedByIdentityOnly: 1 });
  });

  // Fail open: an unreadable page keeps today's behaviour (assessed, insert decides) and is counted.
  it("assesses a candidate whose page date cannot be read, and counts it", async () => {
    const { service, calls } = setup([candidate(FRESH_URL)], async () => PAGE_DATE_UNAVAILABLE);

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(calls.qualityItems).toBe(1);
    expect(result.persistedRunCounts?.intake).toMatchObject({ pageDateUnreadable: 1, staleBeforeAssessment: 0 });
  });

  it("does not probe a blocked domain, and still records it as blocked_domain", async () => {
    const blocked = "https://www.reuters.com/technology/coding-agent-ships-2026-12-18";
    const { service, probe, calls } = setup(
      [candidate(blocked), candidate(FRESH_URL, "Quasar editor adds pair programming mode")],
      async () => structured(new Date(Date.now() - DAY).toISOString())
    );

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(probe?.mock.calls.map(([url]) => url)).toEqual([FRESH_URL]);
    expect(result.candidateOutcomes.find((o) => o.url === blocked)).toMatchObject({
      outcome: "extraction_failed",
      reason: "blocked_domain",
    });
    expect(calls.qualityItems).toBe(1);
    expect(result.persistedRunCounts?.intake).toMatchObject({ pageDateUnreadable: 0 });
  });

  it("counts a refusal at insert as stale at insert, attributed apart from the early check", async () => {
    const { service } = setup([candidate(FRESH_URL)], async () => null);
    const { PublishedDateRejectedError } = await import("../../lib/services/published-date-resolver");
    (service as unknown as { _articleIngestionService: { ingestArticle: unknown } })._articleIngestionService.ingestArticle = vi.fn(
      async () => {
        throw new PublishedDateRejectedError("stale_article_date", new Date("2026-01-01"), "x");
      }
    );

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(result.persistedRunCounts?.intake).toMatchObject({ staleBeforeAssessment: 0, staleAtInsert: 1 });
  });

  it("paid calls: one search per pass, no extract, and no quality or analysis call for a stale, remembered or duplicate URL", async () => {
    db.priorRuns.push({ createdAt: new Date(), candidateOutcomes: [{ url: "https://openai.com/index/gpt-5-6?src=release", outcome: "quality_rejected" }] });
    const jbEn = "https://blog.jetbrains.com/blog/2026/12/15/redefining-the-ide-intelligence-delivered-everywhere";
    const jbZh = "https://blog.jetbrains.com/zh-hans/blog/2026/12/16/redefining-the-ide-intelligence-delivered-everywhere";
    const { service, calls } = setup(
      [
        candidate(STALE_URL, "Presenting the Codex desktop app for developers"),
        candidate("https://openai.com/de-DE/index/gpt-5-6", "GPT-5.6 frontier intelligence scales for coders"),
        candidate(jbZh, "Redefining the IDE with code intelligence everywhere"),
        candidate(jbEn, "JetBrains brings code intelligence to agents and editors"),
        candidate(FRESH_URL, "Quasar editor adds pair programming mode"),
      ],
      async (url) => (url === STALE_URL ? structured("2026-01-30T00:00:00.000Z") : structured(new Date(Date.now() - DAY).toISOString()))
    );

    await service.runDailyDiscovery({ days: 14 });

    // Base: all 5 reach the quality LLM and the 3 passing ones the analysis call. Now: 2 and 2.
    expect(calls).toEqual({ search: 1, extract: 0, qualityItems: 2, analysis: 2 });
  });
});
