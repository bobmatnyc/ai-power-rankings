import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewsArticleDetail } from "../../lib/news-article";

/**
 * #593: a news article URL whose `[lang]` segment is not a supported locale answers 404.
 *
 * Why: `/sitemap.txt/news/<slug>` answered 500. The `[lang]` layout rejects the
 *   segment (#340), but Next.js renders the page beside the layout, and the
 *   Article template passed the segment to `toLocaleDateString`, a RangeError.
 * What: renders the real page (Article template on, `loadNewsArticle` stubbed
 *   with an article that exists) for each such segment. It must reject with the
 *   error `notFound()` throws, which Next.js answers with HTTP 404. Supported
 *   locales are covered by `tests/unit/article-dates-443.test.tsx`.
 * Test: `npx vitest run tests/unit/news-lang-not-found-593.test.tsx`. No database, no network.
 */

const loadNewsArticle = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("../../lib/news-article", () => ({ loadNewsArticle }));
vi.mock("../../components/news/news-detail-content", () => ({ default: () => null }));

const DETAIL: NewsArticleDetail = {
  article: {
    id: "a1",
    slug: "real-article",
    title: "A real article",
    content: "Body text.",
    summary: "A summary.",
    published_date: "2026-09-01T00:00:00.000Z",
    source: "The Verge",
    source_url: "https://verge.example/a",
    tags: [],
    tool_mentions: [],
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-01T00:00:00.000Z",
  },
  tool: null,
  tools: [],
};

// The first import of the page pulls in its whole tree; a cold import can outlast the 5 s default.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  vi.stubEnv("INSIGHTS_ARTICLE_TEMPLATE", "true");
  loadNewsArticle.mockReset().mockResolvedValue(DETAIL);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function renderPage(lang: string): Promise<string> {
  const { default: NewsArticlePage } = await import("../../app/[lang]/news/[slug]/page");
  return renderToStaticMarkup(await NewsArticlePage({ params: Promise.resolve({ lang, slug: "real-article" }) }));
}

describe("news article page rejects a segment that is not a supported locale (#593)", () => {
  // "xx" is a well-formed tag the date formatter accepts, so it rendered the article instead of throwing.
  it.each(["sitemap.txt", "sitemap_index.xml", "news-sitemap.xml", "sitemap-index.xml", "xx"])(
    "answers 404 for %s",
    async (lang) => {
      await expect(renderPage(lang)).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    }
  );
});
