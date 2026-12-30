import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #590 — a manual ingest stored the LLM's date without checking the page, so an undated page
 * could be stored as 2025-01-01, and as today when the LLM gave no date.
 * What: Drives both manual insert paths (`ArticleIngestionService` into `ArticleDatabaseService`,
 * and `ArticleDatabaseService` alone) with a stubbed analyzer and asserts the `publishedDate`
 * handed to the insert. No stated date and no search date gives null; a stated date is stored.
 * Test: `npx vitest run tests/unit/manual-undated-ingest-590.test.ts`. No network, no DB.
 */

const repo = vi.hoisted(() => ({ createArticle: vi.fn(), createProcessingLog: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../../lib/db/connection", () => ({ getDb: () => ({}) }));
vi.mock("../../lib/db/repositories/articles.repository", () => ({
  ArticlesRepository: class {
    generateUniqueSlug = vi.fn(async () => "claude-code-101");
    createArticle = repo.createArticle;
    createProcessingLog = repo.createProcessingLog;
    updateArticle = vi.fn();
    updateProcessingLog = vi.fn();
  },
}));

import { ArticleDatabaseService } from "../../lib/services/article-db-service";
import { ArticleIngestionService } from "../../lib/services/article-ingestion.service";
import { jinaReaderService } from "../../lib/services/jina-reader.service";
import { pageHtmlCache } from "../../lib/services/page-html-cache";
import * as pagePublishedDate from "../../lib/services/page-published-date";
import { resolveEffectivePublishedDate } from "../../lib/services/published-date-resolver";

const URL = "https://academy.claude.com/courses/claude-code-101";
const PROSE =
  "AI coding agents are changing what it means to write software. Tasks that used to take an afternoon — " +
  "tracing a bug across a large codebase, scaffolding a new service, reviewing a stack of pull requests — " +
  "can now happen in a single focused session, with an agent that reads your code and runs your tests. ";
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

type Path = "ingestion service" | "database service";
const PATHS: Path[] = ["ingestion service", "database service"];

interface Page {
  llmDate?: string;
  body?: string;
  head?: string;
  searchDate?: string;
}

function analysis(publishedDate: string | undefined) {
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

/** Runs a manual URL ingest to the end and returns the date the insert received. */
async function storedDate(path: Path, { llmDate, body = "", head = "", searchDate }: Page): Promise<unknown> {
  const html =
    `<html><head><title>Claude Code 101</title>${head}</head><body><main><h1>Claude Code 101</h1>` +
    `<p>${body}</p><p>${PROSE.repeat(6)}</p></main></body></html>`;
  pageHtmlCache.put(URL, html);
  const service = path === "ingestion service" ? new ArticleIngestionService() : new ArticleDatabaseService();
  const analyzer = { value: { analyzeContent: async () => analysis(llmDate) } };
  Object.defineProperty(service, path === "ingestion service" ? "_aiAnalyzer" : "aiAnalyzer", analyzer);
  Object.defineProperty(service, "getCurrentState", {
    value: async () => ({ currentRankings: [], existingTools: [], existingCompanies: [] }),
  });
  const metadata = searchDate ? { publishedDate: searchDate } : undefined;
  await service.ingestArticle({ type: "url", input: URL, metadata, dryRun: false });
  expect(repo.createArticle).toHaveBeenCalledTimes(1);
  return repo.createArticle.mock.calls[0]![0].publishedDate;
}

beforeEach(() => {
  vi.stubEnv("OPENROUTER_API_KEY", "test-key"); // the analyzer is replaced; nothing calls OpenRouter
  vi.spyOn(jinaReaderService, "isAvailable").mockReturnValue(false);
  for (const name of ["getAllTools", "getCurrentRankings", "getExistingToolNames", "getExistingCompanyNames"]) {
    vi.spyOn(ArticleDatabaseService.prototype as never, name as never).mockResolvedValue([] as never);
  }
  vi.spyOn(ArticleDatabaseService.prototype as never, "createRankingsSnapshot" as never).mockResolvedValue({} as never);
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
  repo.createArticle.mockReset().mockResolvedValue({ id: "article-1" });
  repo.createProcessingLog.mockReset().mockResolvedValue({ id: "log-1" });
});
afterEach(() => {
  pageHtmlCache.take(URL);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(PATHS)("manual ingest through the %s (#590)", (path) => {
  it.each([
    ["a made-up January 1", "2025-01-01"],
    ["a made-up recent date", daysAgo(2).slice(0, 10)],
    ["a year", "2025"],
    ["text that is not a date", "unknown"],
    ["no date at all", undefined],
  ])("stores null for an undated page when the LLM gives %s", async (_label, llmDate) => {
    expect(await storedDate(path, { llmDate })).toBeNull();
    expect(repo.createProcessingLog.mock.calls[0]![0].debugInfo).toMatchObject({ effectivePublishedDate: null });
  });

  it("stores null, not January 1, when the page states only a year", async () => {
    const head = '<meta property="article:published_time" content="2025">';
    expect(await storedDate(path, { llmDate: "2025-01-01", head, body: "Published 2025" })).toBeNull();
  });

  it("stores null when the only stated date is in the future", async () => {
    expect(await storedDate(path, { llmDate: "2999-03-03", body: "Webinar on March 3, 2999" })).toBeNull();
  });

  it.each([
    ["old", "2025-03-03", "Published March 3, 2025"],
    ["French", "2025-12-22", "Publié le 22 décembre 2025"],
  ])("stores the %s date the page states", async (_label, llmDate, body) => {
    expect(await storedDate(path, { llmDate, body })).toEqual(new Date(llmDate));
  });

  it("stores a stated old date over a recent search date", async () => {
    const page = { llmDate: "2025-03-03", body: "Published March 3, 2025", searchDate: daysAgo(2) };
    expect(await storedDate(path, page)).toEqual(new Date("2025-03-03"));
  });

  it("stores the date the page's metadata states, whatever the LLM gives", async () => {
    const head = '<meta property="article:published_time" content="2025-08-07T10:00:00Z">';
    for (const llmDate of [undefined, "2025-01-01"]) {
      repo.createArticle.mockClear();
      expect(await storedDate(path, { llmDate, head })).toEqual(new Date("2025-08-07T10:00:00Z"));
    }
  });

  it("keeps the supplied search date for an undated page, never the LLM date", async () => {
    const searchDate = daysAgo(40);
    expect(await storedDate(path, { llmDate: "2025-01-01", searchDate })).toEqual(new Date(searchDate));
  });
});

describe("the manual resolver has no default date (#590)", () => {
  it.each([
    ["an unparseable search date", { searchDate: "soon" }],
    ["a future search date", { searchDate: "2999-01-01" }],
    ["an LLM date nobody checked", { articleDate: "2025-01-01" }],
    ["an unreadable page", { pageDate: pagePublishedDate.PAGE_DATE_UNAVAILABLE }],
  ])("returns null for %s", (_label, input) => {
    expect(resolveEffectivePublishedDate(input)).toEqual({ date: null, source: "fallback" });
  });

  // #595: this once returned the <time> date, which can be an event's.
  it("does not take a lone <time> date as the publication date", () => {
    const pageDate = { value: "2025-08-07T00:00:00.000Z", strength: "time_element" } as const;
    expect(resolveEffectivePublishedDate({ pageDate }).date).toBeNull();
  });
});

describe("pageStatesDateInAnyLocale (#590)", () => {
  it.each([
    "December 22, 2025",
    "Dec 22,2025",
    "22-Dec-2025",
    "22. Dezember 2025",
    "le 22 décembre 2025",
    "22 de diciembre de 2025",
    "22 dicembre 2025",
    "22 грудня 2025",
    "22. prosinca 2025.",
    "2025年12月22日",
    "2025년 12월 22일",
  ])("reads %j", (text) => {
    expect(pagePublishedDate.pageStatesDateInAnyLocale(`x ${text} y`, "2025-12-22")).toBe(true);
  });

  it.each(["December 22", "décembre 2025", "122 décembre 2025", "22 novembre 2025", "2025年12月2日", PROSE])(
    "does not read %j as that day",
    (text) => {
      expect(pagePublishedDate.pageStatesDateInAnyLocale(text, "2025-12-22")).toBe(false);
    }
  );
});
