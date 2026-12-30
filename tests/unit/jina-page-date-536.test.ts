import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #536 — with JINA_API_KEY set, a successful Jina read skipped the HTML
 * fetch, so the page's own date was never read. Jina's JSON reply carries the
 * date as `data.publishedTime` (recorded 2026-12-09 against a github.blog
 * post), while the reader looked for `publishedDate`, so the page date was
 * always null on this path and only the LLM date was left.
 * What: Pins that the Jina path reads `data.publishedTime`; that when Jina
 * gives no date, the raw page is fetched and its date read; and that a failed
 * raw fetch rejects the automated candidate instead of trusting the LLM date.
 * Test: `npx vitest run tests/unit/jina-page-date-536.test.ts`. No network, no DB.
 */

vi.hoisted(() => {
  process.env.JINA_API_KEY = "test-key-536";
});

vi.mock("../../lib/services/provider-usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/services/provider-usage")>()),
  recordCrawlUsage: vi.fn().mockResolvedValue(undefined),
}));

import { ContentExtractor } from "../../lib/services/article-ingestion.service";
import { resolveEffectivePublishedDate } from "../../lib/services/published-date-resolver";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const PAGE_URL = "https://openai.com/index/introducing-gpt-5-for-developers/";

// Same OpenAI-shaped page as search-date-verification-536.test.ts: a 2025
// publicationDateText plus a stray 2026 <time>.
const OPENAI_SHAPED_HTML = `<html><head><title>Introducing GPT-5 for developers</title></head>
<body><header><time dateTime="2026-12-02">Dec 2, 2026</time></header>
<main><p>August 7, 2025</p><h1>Introducing GPT-5 for developers</h1></main>
<script>self.__next_f.push([1,"{\\"publicationDateText\\":\\"August 7, 2025\\",\\"slug\\":\\"introducing-gpt-5-for-developers\\"}"])</script></body></html>`;

/** Shaped like r.jina.ai's JSON reply for the OpenAI page: meta tags, no publishedTime. */
function jinaBody(publishedTime?: string): unknown {
  return {
    code: 200,
    status: 20000,
    data: {
      title: "Introducing GPT-5 for developers",
      url: PAGE_URL,
      content: "Today, we're releasing GPT-5 in our API platform. ".repeat(10),
      ...(publishedTime ? { publishedTime } : {}),
      metadata: { "og:type": "article", "og:site_name": "OpenAI" },
      usage: { tokens: 120 },
    },
  };
}

/** Routes r.jina.ai to `jina`, and every other URL (the raw page) to `page`. */
function stubFetch(jina: unknown, page: () => Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
    String(input).startsWith("https://r.jina.ai/")
      ? new Response(JSON.stringify(jina), { status: 200 })
      : page()
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The insert path's resolver call for an automated recency candidate whose LLM read the stray date. */
function resolveCandidate(pageDate: Awaited<ReturnType<ContentExtractor["extractFromUrl"]>>["pageDate"]) {
  return resolveEffectivePublishedDate({
    articleDate: "2026-12-02",
    searchDate: "2026-12-02T00:00:00.000Z",
    pageDate,
    discoveredVia: "recency",
    discoveredAt: new Date(NOW).toISOString(),
    nowMs: NOW,
    windowDays: 14,
  });
}

describe("ContentExtractor Jina path page date (#536)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads the raw page when Jina gives no date, and the stale page date rejects", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fetchMock = stubFetch(jinaBody(), async () => new Response(OPENAI_SHAPED_HTML, { status: 200 }));

    const result = await new ContentExtractor().extractFromUrl(PAGE_URL);

    expect(fetchMock).toHaveBeenCalledWith(PAGE_URL, expect.anything());
    expect(result.pageDate).toEqual({ value: "2025-08-07T00:00:00.000Z", strength: "structured" });
    expect(() => resolveCandidate(result.pageDate)).toThrow(
      expect.objectContaining({ reason: "stale_article_date", articleDate: "2025-08-07T00:00:00.000Z" })
    );
  });

  it("reads Jina's data.publishedTime and skips the raw fetch", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fetchMock = stubFetch(jinaBody("2025-02-06T17:04:30.000Z"), async () => {
      throw new Error("raw page must not be fetched");
    });

    const result = await new ContentExtractor().extractFromUrl(PAGE_URL);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.pageDate).toEqual({ value: "2025-02-06T00:00:00.000Z", strength: "structured" });
  });

  // Error arm: a page whose date could not be read must not pass on the LLM date alone.
  it.each([
    ["a network error", async () => Promise.reject(new Error("ECONNRESET"))],
    ["an HTTP 503", async () => new Response("unavailable", { status: 503 })],
  ])("rejects the candidate as unverified when the raw fetch fails with %s", async (_label, page) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    stubFetch(jinaBody(), page);

    const result = await new ContentExtractor().extractFromUrl(PAGE_URL);

    expect(result.content).toContain("GPT-5");
    expect(() => resolveCandidate(result.pageDate)).toThrow(
      expect.objectContaining({ reason: "unverified_search_date" })
    );
  });
});
