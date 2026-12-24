import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #588 — run f407d63f (2026-12-24) refused academy.claude.com/courses/claude-code-101 at
 * insert as `stale_article_date` and logged `articleDate=2025-01-01T00:00:00.000Z`. The page
 * states no date; the analyzer prompt asks for `YYYY-MM-DD`, and the LLM filled the field with
 * a placeholder full date. The resolver took any full-looking LLM date as the article's date.
 * What: Drives the real insert path — `ArticleIngestionService.ingestArticle` (raw HTML page and
 * Jina reader) into `ArticleDatabaseService.ingestArticle` and `resolveEffectivePublishedDate` —
 * with an academy-shaped page and a stubbed analyzer. An LLM date the page text does not state
 * is refused as `unverified_search_date` with `articleDate: null`, on the window and the
 * recency pass (no run-clock insert). A date the page states keeps the stale/fresh judgement.
 * Test: `npx vitest run tests/unit/placeholder-article-date-588.test.ts`. No network, no DB.
 */

const createArticle = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("../../lib/db/connection", () => ({ getDb: () => ({}) }));
vi.mock("../../lib/db/repositories/articles.repository", () => ({
  ArticlesRepository: class {
    generateUniqueSlug = vi.fn(async () => "claude-code-101");
    createArticle = createArticle;
  },
}));

import { ArticleDatabaseService } from "../../lib/services/article-db-service";
import { ArticleIngestionService } from "../../lib/services/article-ingestion.service";
import { jinaReaderService } from "../../lib/services/jina-reader.service";
import { pageHtmlCache } from "../../lib/services/page-html-cache";
import { pageStatesDate } from "../../lib/services/page-published-date";
import { PublishedDateRejectedError, resolveEffectivePublishedDate } from "../../lib/services/published-date-resolver";

const URL = "https://academy.claude.com/courses/claude-code-101";
const NOW = Date.UTC(2026, 11, 24, 6, 0, 0);
const PROSE =
  "AI coding agents are changing what it means to write software. Tasks that used to take an afternoon — " +
  "tracing a bug across a large codebase, scaffolding a new service, reviewing a stack of pull requests — " +
  "can now happen in a single focused session, with an agent that reads your code and runs your tests. ";

/** Shaped like the served academy page: no JSON-LD date, no dated <time>, no year anywhere. */
const academyHtml = (extra = "") =>
  `<html><head><title>Claude Code 101 · Claude Academy</title></head><body><main><h1>Claude Code 101</h1>${extra}` +
  `<p>${PROSE.repeat(6)}</p><p>Lessons: setup, context, workflows.</p></main></body></html>`;

function analysis(publishedDate: string) {
  return {
    title: "Claude Code 101",
    summary: "An introductory course on Claude Code.",
    rewritten_content: `Claude Code 101, published ${publishedDate}.`, // a rewrite is not the page
    source: "Claude Academy",
    published_date: publishedDate,
    category: "Code Assistant",
    tags: [],
    tool_mentions: [],
    company_mentions: [],
    overall_sentiment: 0,
    importance_score: 5,
    key_insights: [],
  };
}

function ingestionService(publishedDate: string): ArticleIngestionService {
  const service = new ArticleIngestionService();
  Object.defineProperty(service, "_aiAnalyzer", { value: { analyzeContent: async () => analysis(publishedDate) } });
  Object.defineProperty(service, "getCurrentState", {
    value: async () => ({ currentRankings: [], existingTools: [], existingCompanies: [] }),
  });
  return service;
}

type Reader = "html" | "jina";

async function ingest(reader: Reader, publishedDate: string, metadata: Record<string, unknown>, extra = "") {
  const html = academyHtml(extra);
  pageHtmlCache.put(URL, html);
  if (reader === "jina") {
    vi.spyOn(jinaReaderService, "isAvailable").mockReturnValue(true);
    vi.spyOn(jinaReaderService, "fetchArticle").mockResolvedValue({
      content: `# Claude Code 101\n\n${extra.replace(/<[^>]+>/g, "")}\n\n${PROSE.repeat(6)}`,
      metadata: { title: "Claude Code 101 · Claude Academy" },
    } as unknown as Awaited<ReturnType<typeof jinaReaderService.fetchArticle>>);
  } else {
    vi.spyOn(jinaReaderService, "isAvailable").mockReturnValue(false);
  }
  try {
    await ingestionService(publishedDate).ingestArticle({ type: "url", input: URL, metadata, dryRun: false });
  } catch (error) {
    return error;
  }
  return undefined;
}

const windowPass = { isAutoIngested: true, discoveredVia: "window", discoveredAt: new Date(NOW).toISOString(), publishedDate: "2026-12-18T22:00:00.000Z" };
const recencyPass = { isAutoIngested: true, discoveredVia: "recency", discoveredAt: new Date(NOW).toISOString() };

beforeEach(() => {
  vi.stubEnv("OPENROUTER_API_KEY", "test-key"); // the analyzer is replaced; nothing calls OpenRouter
  for (const name of ["getAllTools", "getCurrentRankings", "getExistingToolNames", "getExistingCompanyNames"]) {
    vi.spyOn(ArticleDatabaseService.prototype as never, name as never).mockResolvedValue([] as never);
  }
  vi.spyOn(ArticleDatabaseService.prototype as never, "createRankingsSnapshot" as never).mockResolvedValue({} as never);
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
  createArticle.mockReset().mockRejectedValue(new Error("inserted")); // reaching insert fails loudly
});
afterEach(() => {
  pageHtmlCache.take(URL);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("an LLM date the page does not state is unknown (#588)", () => {
  it.each([
    ["html", "2025-01-01", windowPass],
    ["jina", "2025-01-01", windowPass],
    ["html", "2025", windowPass],
    ["jina", "January 2025", windowPass],
    // Fail-open check: dropping the date as absent would give a recency candidate the run clock.
    ["html", "2025-01-01", recencyPass],
    ["jina", "January 2025", recencyPass],
    ["html", "2026-12-23", recencyPass], // a fresh-looking date the page never states
  ] as const)("refuses the %s page with LLM date %j as unverified, not stale or fresh", async (reader, date, metadata) => {
    const error = await ingest(reader, date, metadata);

    expect(error).toBeInstanceOf(PublishedDateRejectedError);
    expect(error).toMatchObject({ reason: "unverified_search_date", articleDate: null });
    expect(createArticle).not.toHaveBeenCalled();
  });

  it.each(["html", "jina"] as const)("still refuses as stale on a full date the %s page states", async (reader) => {
    const error = await ingest(reader, "2025-03-03", windowPass, "<p>Published March 3, 2025</p>");

    expect(error).toMatchObject({ reason: "stale_article_date", articleDate: "2025-03-03T00:00:00.000Z" });
    expect(createArticle).not.toHaveBeenCalled();
  });

  it("keeps a fresh full date the page states as the article date", () => {
    const text = `Posted 20 Dec 2026. ${PROSE}`;
    const articleDateOnPage = pageStatesDate(text, "2026-12-20");

    expect(articleDateOnPage).toBe(true);
    expect(
      resolveEffectivePublishedDate({ articleDate: "2026-12-20", articleDateOnPage, pageDate: null, discoveredVia: "window", nowMs: NOW })
    ).toEqual({ date: new Date("2026-12-20"), source: "article" });
  });

});

/** #588 review: a manual ingest through ArticleDatabaseService; returns the row handed to createArticle. */
async function manualInsert(text: string, publishedDate: string, metadata?: Record<string, unknown>) {
  const service = new ArticleDatabaseService();
  Object.defineProperty(service, "aiAnalyzer", { value: { analyzeContent: async () => analysis(publishedDate) } });
  await service.ingestArticle({ type: "text", input: text, metadata, dryRun: false }).catch(() => undefined);
  expect(createArticle).toHaveBeenCalledTimes(1);
  return createArticle.mock.calls[0][0] as { publishedDate: Date | null };
}

describe("the manual path stores no fabricated date (#588 review)", () => {
  // On 899e504 the unstated LLM date was dropped and the fallback stamped today's date.
  it.each(["2025-01-01", "2024-06-30"])("stores no published date for an unstated LLM date %j, not today", async (date) => {
    const row = await manualInsert(PROSE, date);
    expect(row.publishedDate).toBeNull();
  });

  it("returns a null date from the resolver, not today or January 1", () => {
    expect(resolveEffectivePublishedDate({ articleDate: "2025-01-01", articleDateOnPage: false, nowMs: NOW })).toEqual({
      date: null,
      source: "fallback",
    });
  });

  it("keeps an old date the page states, as on main", async () => {
    const row = await manualInsert(`Posted June 30, 2024. ${PROSE}`, "2024-06-30");
    expect(row.publishedDate?.toISOString()).toBe("2024-06-30T00:00:00.000Z");
  });

  it("keeps the search date when the LLM date is unstated, as on main", async () => {
    const row = await manualInsert(PROSE, "2025-01-01", { publishedDate: "2024-03-01T00:00:00.000Z" });
    expect(row.publishedDate?.toISOString()).toBe("2024-03-01T00:00:00.000Z");
  });
});

describe("pageStatesDate (#588)", () => {
  it.each([
    ["2026-12-20", "Updated 2026-12-20"],
    ["2026-12-20", "December 20, 2026"],
    ["2026-12-20", "20th of December 2026"],
    ["2026-12-20", "20/12/2026"],
    ["2026-12-05", "12/05/2026"],
    ["December 20, 2026", "Dec 20 2026"],
  ])("finds %j in %j", (date, text) => {
    expect(pageStatesDate(text, date)).toBe(true);
  });

  it.each([
    ["2025-01-01", PROSE],
    ["2025-01-01", "© 2025 Anthropic"],
    ["2025-01-01", "January 2025"],
    ["2025", "2025"],
    ["2026-12-20", "December 21, 2026"],
  ])("does not find %j in %j", (date, text) => {
    expect(pageStatesDate(text, date)).toBe(false);
  });
});
