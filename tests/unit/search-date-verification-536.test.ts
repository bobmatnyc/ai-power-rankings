import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #536 — the 2026-12-09 06:00Z run inserted three 2025 OpenAI posts dated
 * 2026-12-02 with dateSource "search". Their pages state the real date in
 * `"publicationDateText":"August 7, 2025"` and also carry an unrelated
 * `<time dateTime="2026-12-02">` element.
 * What: Pins that a search date is never used alone for an automated candidate:
 * an older article date rejects it as stale (both passes), no article date
 * rejects it as unverified, a stray `<time>` cannot outrank the page's
 * publication field, and a failed date read never falls back to the search date.
 * Test: `npx vitest run tests/unit/search-date-verification-536.test.ts`. No network, no DB.
 */

vi.mock("../../lib/services/jina-reader.service", () => ({
  jinaReaderService: { isAvailable: () => false, fetchArticle: vi.fn() },
}));

import { extractPagePublishedDate } from "../../lib/services/page-published-date";
import { resolveEffectivePublishedDate } from "../../lib/services/published-date-resolver";
import { ContentExtractor } from "../../lib/services/article-ingestion.service";

const NOW = new Date("2026-12-09T06:00:00.000Z").getTime();
const SEARCH_DATE = "2026-12-02T00:00:00.000Z";
const WINDOW_DAYS = 14;

// Shaped like openai.com/index/introducing-gpt-5-for-developers on 2026-12-09:
// no article:published_time, no JSON-LD datePublished.
const OPENAI_SHAPED_HTML = `<html><head><title>Introducing GPT-5 for developers</title></head>
<body><header><time dateTime="2026-12-02">Dec 2, 2026</time></header>
<main><p>August 7, 2025</p><h1>Introducing GPT-5 for developers</h1>
<p>${"GPT-5 is our best model yet for coding and agentic tasks. ".repeat(8)}</p></main>
<script>self.__next_f.push([1,"{\\"publicationDateText\\":\\"August 7, 2025\\",\\"slug\\":\\"introducing-gpt-5-for-developers\\"}"])</script></body></html>`;

/** Runs the resolver as the insert path does for an automated candidate. */
function resolveAutomated(overrides: Parameters<typeof resolveEffectivePublishedDate>[0]) {
  return resolveEffectivePublishedDate({
    searchDate: SEARCH_DATE,
    discoveredVia: "window",
    discoveredAt: NOW,
    nowMs: NOW,
    windowDays: WINDOW_DAYS,
    ...overrides,
  });
}

describe("extractPagePublishedDate (#536)", () => {
  it("reads the publication field and ignores a stray <time> on an OpenAI-shaped page", () => {
    expect(extractPagePublishedDate(OPENAI_SHAPED_HTML)).toEqual({
      value: "2025-08-07T00:00:00.000Z",
      strength: "structured",
    });
  });

  it.each([
    ['<meta property="article:published_time" content="2025-08-07T17:00:00Z">', "2025-08-07T17:00:00.000Z"],
    ['<script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2025-11-13"}</script>', "2025-11-13T00:00:00.000Z"],
  ])("reads a structured field: %s", (html, expected) => {
    expect(extractPagePublishedDate(html)).toEqual({ value: expected, strength: "structured" });
  });

  it("uses a <time> element only when every one names the same day", () => {
    expect(extractPagePublishedDate('<time datetime="2025-09-15">x</time>')).toEqual({
      value: "2025-09-15T00:00:00.000Z",
      strength: "time_element",
    });
    expect(
      extractPagePublishedDate('<time datetime="2025-09-15">a</time><time datetime="2026-12-02">b</time>')
    ).toBeNull();
  });

  it("returns null for an unparseable date field", () => {
    expect(extractPagePublishedDate('{"datePublished":"not a date"}')).toBeNull();
  });
});

describe("resolveEffectivePublishedDate - search date verification (#536)", () => {
  it("rejects as stale when an older article date overrides the search date (window pass)", () => {
    expect(() => resolveAutomated({ articleDate: "2025-08-07" })).toThrow(
      expect.objectContaining({ name: "PublishedDateRejectedError", reason: "stale_article_date" })
    );
  });

  // The recency pass skips the freshness gate (passesFreshnessGate), so this is its only stale check.
  it("rejects as stale on the recency pass too", () => {
    expect(() => resolveAutomated({ articleDate: "2025-08-07", discoveredVia: "recency" })).toThrow(
      expect.objectContaining({ reason: "stale_article_date", articleDate: "2025-08-07T00:00:00.000Z" })
    );
  });

  it("rejects the OpenAI-shaped page as stale even when the LLM read the stray 2026 date", () => {
    expect(() =>
      resolveAutomated({
        articleDate: "2026-12-02",
        pageDate: extractPagePublishedDate(OPENAI_SHAPED_HTML),
        discoveredVia: "recency",
      })
    ).toThrow(expect.objectContaining({ reason: "stale_article_date" }));
  });

  it("rejects a search date with no article date under unverified_search_date", () => {
    expect(() => resolveAutomated({ articleDate: undefined, pageDate: null })).toThrow(
      expect.objectContaining({ reason: "unverified_search_date", articleDate: null })
    );
  });

  it("leaves an article-sourced date unchanged", () => {
    const articleDate = "2026-12-08T09:00:00.000Z";
    const resolved = resolveAutomated({ articleDate });
    expect(resolved).toEqual({ date: new Date(articleDate), source: "article" });
  });

  it("confirms with a fresh structured page date as an article date", () => {
    const resolved = resolveAutomated({
      articleDate: undefined,
      pageDate: { value: "2026-12-03T00:00:00.000Z", strength: "structured" },
    });
    expect(resolved).toEqual({ date: new Date("2026-12-03T00:00:00.000Z"), source: "article" });
  });

  // Error arm: a date check that produced garbage must not fall back to the search date.
  it("rejects rather than using the search date when every article date fails to parse", () => {
    expect(() =>
      resolveAutomated({
        articleDate: "not a date at all",
        pageDate: { value: "garbage", strength: "time_element" },
      })
    ).toThrow(expect.objectContaining({ reason: "unverified_search_date" }));
  });
});

describe("ContentExtractor page date (#536)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns the page's own date from the fetched HTML", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(OPENAI_SHAPED_HTML, { status: 200 }))
    );

    const result = await new ContentExtractor().extractFromUrl("https://openai.com/index/x/");

    expect(result.pageDate).toEqual({ value: "2025-08-07T00:00:00.000Z", strength: "structured" });
  });

  // Error arm: a fetch failure throws, so the insert path never reaches the resolver or the insert.
  it("throws on a fetch failure instead of returning a dateless page", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNRESET")));

    await expect(new ContentExtractor().extractFromUrl("https://openai.com/index/x/")).rejects.toThrow(
      /ECONNRESET/
    );
  });
});
