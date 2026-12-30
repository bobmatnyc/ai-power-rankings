import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #595 — a manual ingest took any day the page mentions as its publication date, so "models
 * after January 1, 2025" stored 2025-01-01 over a supplied search date, and the dry-run preview
 * showed a date the insert did not store.
 * What: Drives both manual paths twice, as a dry run and as an insert, with a stubbed analyzer, and
 * asserts the stored date and that the preview equals it. An unreadable page stores no event date.
 * Test: `npx vitest run tests/unit/manual-event-date-595.test.ts`. No network, no DB.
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
import { PAGE_DATE_UNAVAILABLE } from "../../lib/services/page-published-date";
import { htmlBlocks, manualPageDate, pageStatesPublicationDate, textBlocks } from "../../lib/services/publication-byline";
import * as publicPageFetch from "../../lib/services/public-page-fetch";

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

async function ingest(path: Path, llmDate: string | undefined, searchDate: string | undefined, dryRun: boolean) {
  const service = path === "ingestion service" ? new ArticleIngestionService() : new ArticleDatabaseService();
  const analyzer = { value: { analyzeContent: async () => analysis(llmDate) } };
  Object.defineProperty(service, path === "ingestion service" ? "_aiAnalyzer" : "aiAnalyzer", analyzer);
  Object.defineProperty(service, "getCurrentState", {
    value: async () => ({ currentRankings: [], existingTools: [], existingCompanies: [] }),
  });
  const metadata = searchDate ? { publishedDate: searchDate } : undefined;
  return service.ingestArticle({ type: "url", input: URL, metadata, dryRun });
}

/** Runs the same manual URL ingest as a dry run and for real; returns the previewed and the stored date. */
async function dates(path: Path, { llmDate, body = "", head = "", searchDate }: Page) {
  const html =
    `<html><head><title>Claude Code 101</title>${head}</head><body><main><h1>Claude Code 101</h1>` +
    `<p>${body}</p><p>${PROSE.repeat(6)}</p></main></body></html>`;
  pageHtmlCache.put(URL, html);
  const preview = (await ingest(path, llmDate, searchDate, true)) as { article: { publishedDate?: Date } };
  expect(repo.createArticle).not.toHaveBeenCalled();
  pageHtmlCache.put(URL, html);
  await ingest(path, llmDate, searchDate, false);
  expect(repo.createArticle).toHaveBeenCalledTimes(1);
  return {
    previewed: preview.article.publishedDate ?? null,
    stored: repo.createArticle.mock.calls[0]![0].publishedDate as Date | null,
  };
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
  repo.createArticle.mockReset().mockImplementation(async () => ({ id: "article-1" }));
  repo.createProcessingLog.mockReset().mockResolvedValue({ id: "log-1" });
});
afterEach(() => {
  pageHtmlCache.take(URL);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const EVENT = "The benchmark covers models released after January 1, 2025.";

describe.each(PATHS)("manual ingest through the %s (#595)", (path) => {
  it.each([
    ["prose", EVENT],
    ["a sentence about another work", "Published on January 1, 2025, the study compares ten agents."],
    ["a mid-sentence mention", "The paper was published January 1, 2025 and covers ten agents."],
    ["a lone <time> element", '<time datetime="2025-01-01">January 1, 2025</time> Launch webinar'],
    ["a release date", "Release date: January 1, 2025"],
    ["a headline", "Study Published January 1, 2025"],
    ["a longer headline", "Study Published January 1, 2025 Finds AI Agents Slow Developers"],
    ["a reference", "References: Smith et al., Agents at Work. Published January 1, 2025. doi:10.1/x"],
    ["a sentence", "GPT-5 Published on January 1, 2025. We test it."],
    ["a film release date", "映画 公開日：2025年1月1日"],
    ["a heading of its own", "</p><h2>Published January 1, 2025: a study</h2><p>"],
    ["a heading that is only the date", "</p><h2>Published January 1, 2025</h2><p>"],
    ["a list entry", "</p><ul><li>Published January 1, 2025</li></ul><p>"],
    ["a block below the body text", `${PROSE}</p><p>Published January 1, 2025.`],
  ])("does not store an event date given in %s", async (_label, body) => {
    const llmDate = "2025-01-01";
    expect(await dates(path, { llmDate, body })).toEqual({ previewed: null, stored: null });
    repo.createArticle.mockClear();
    const searchDate = daysAgo(2);
    const searched = new Date(searchDate);
    expect(await dates(path, { llmDate, body, searchDate })).toEqual({ previewed: searched, stored: searched });
  });

  it("does not take an event date from a page that states another publication date", async () => {
    const page = { llmDate: "2025-01-01", body: `Published March 3, 2025</p><p>${EVENT}` };
    expect(await dates(path, page)).toEqual({ previewed: null, stored: null });
  });

  it("previews no date when the page states none and the insert stores none", async () => {
    expect(await dates(path, { llmDate: daysAgo(2).slice(0, 10) })).toEqual({ previewed: null, stored: null });
  });

  it.each([
    ["a labelled date", { llmDate: "2025-03-03", body: `Published March 3, 2025</p><p>${EVENT}` }],
    ["a byline with a section", { llmDate: "2025-03-03", body: "Published March 3, 2025 in News" }],
    ["a byline with an update", { llmDate: "2025-03-03", body: "Published March 3, 2025, Updated March 5" }],
    ["a Ukrainian byline", { llmDate: "2025-03-03", body: "Опубліковано: 3 березня 2025 р." }],
    ["a labelled <time>, with no LLM date", { body: 'Posted on <time datetime="2025-03-03">March 3, 2025</time>' }],
    [
      "page metadata, whatever the LLM gives",
      { llmDate: "2025-01-01", body: EVENT, head: '<meta property="article:published_time" content="2025-03-03">' },
    ],
  ])("keeps the publication date stated by %s over a search date", async (_label, page) => {
    const date = new Date("2025-03-03");
    expect(await dates(path, { ...page, searchDate: daysAgo(2) })).toEqual({ previewed: date, stored: date });
  });

  it("stores no event date when the page's own date could not be read", async () => {
    vi.spyOn(jinaReaderService, "isAvailable").mockReturnValue(true);
    vi.spyOn(jinaReaderService, "fetchArticle").mockResolvedValue({
      content: `${EVENT}\n\n${PROSE.repeat(6)}`,
      metadata: { title: "Claude Code 101" },
    } as never);
    const fetchPage = vi.spyOn(publicPageFetch, "fetchPublicHtml").mockRejectedValue(new Error("HTTP 503"));
    const preview = (await ingest(path, "2025-01-01", undefined, true)) as { article: { publishedDate?: Date } };
    await ingest(path, "2025-01-01", undefined, false);
    expect(fetchPage).toHaveBeenCalledTimes(2); // the page date read did fail, twice
    const stored = repo.createArticle.mock.calls[0]![0].publishedDate;
    expect({ previewed: preview.article.publishedDate ?? null, stored }).toEqual({ previewed: null, stored: null });
  });
});

describe("the automated date rule is unchanged (#595)", () => {
  const automated = { discoveredVia: "window", discoveredAt: new Date().toISOString() } as const;
  const recent = daysAgo(2).slice(0, 10);

  async function run(llmDate: string, dryRun: boolean) {
    pageHtmlCache.put(URL, `<main><p>Launched ${recent}. ${PROSE.repeat(6)}</p></main>`);
    const service = new ArticleIngestionService();
    Object.defineProperty(service, "_aiAnalyzer", { value: { analyzeContent: async () => analysis(llmDate) } });
    Object.defineProperty(service, "getCurrentState", {
      value: async () => ({ currentRankings: [], existingTools: [], existingCompanies: [] }),
    });
    return service.ingestArticle({ type: "url", input: URL, metadata: automated, dryRun });
  }

  it("still stores an LLM date the page text states without a label", async () => {
    await run(recent, false);
    expect(repo.createArticle.mock.calls[0]![0].publishedDate).toEqual(new Date(recent));
  });

  it("refuses an unsupported date at insert, and a dry run previews no date without throwing", async () => {
    await expect(run("2025-01-01", false)).rejects.toThrow("unverified_search_date");
    expect(((await run("2025-01-01", true)) as { article: { publishedDate?: Date } }).article.publishedDate).toBeUndefined();
  });
});

describe("pageStatesPublicationDate (#595)", () => {
  const states = (block: string, date: string) => pageStatesPublicationDate(["Claude Code 101", block, PROSE], date);

  it.each([
    "Published January 1, 2025",
    "Published: January 1, 2025.",
    "PUBLISHED JANUARY 1, 2025",
    "Published Jan 1, 2025 · 5 min read",
    "By Jane Doe · Published January 1, 2025",
    "Posted on Wednesday, January 1, 2025 at 10:00 AM",
    "Posted by Jane Doe on January 1, 2025",
    "Published January 1, 2025 by Jane Doe",
    "Published January 1, 2025 in News",
    "Published January 1, 2025, Updated March 3",
    "Date published: 2025-01-01",
    "Published 01/01/2025",
    "Veröffentlicht am 1. Januar 2025 um 10:00 Uhr",
    "Publié le mercredi 1er janvier 2025",
    "Pubblicato il 1 gennaio 2025",
    "Publicado el 1 de enero de 2025",
    "Опубліковано 1 січня 2025",
    "Опубліковано: 1 січня 2025 р.",
    "Objavljeno 1. siječnja 2025.",
    "公開日：2025年1月1日",
    "게시일: 2025년 1월 1일",
    "发布时间：2025年1月1日",
  ])("reads the byline %j", (block) => {
    expect(states(block, "2025-01-01")).toBe(true);
  });

  it.each([
    "January 1, 2025",
    "Study Published January 1, 2025",
    "Unpublished January 1, 2025",
    "Originally Published January 1, 2025",
    "Updated January 1, 2025",
    "Published January 1, 2025: a study",
    "Published January 1, 2025 in Nature",
    "Published January 1, 2025, Nature 12",
    "Published January 1, 2025 the rule applies",
    "Published on January 1, 2025, the study compares ten agents.",
    "Published January 1, 2025. doi:10.1/x",
    "By Smith, Agents at Work. Published January 1, 2025.",
    "映画 公開日：2025年1月1日",
  ])("does not read %j as a byline", (block) => {
    expect(states(block, "2025-01-01")).toBe(false);
  });

  it("confirms nothing without blocks, or when two bylines disagree", () => {
    expect(pageStatesPublicationDate([], "2025-01-01")).toBe(false);
    const both = ["Published January 1, 2025", "Published March 3, 2025"];
    for (const date of ["2025-01-01", "2025-03-03"]) expect(pageStatesPublicationDate(both, date)).toBe(false);
  });

  it.each(["2025-02-03", "2025-03-02"])("does not guess the day/month order of 02/03/2025 (%s)", (date) => {
    expect(states("Published 02/03/2025", date)).toBe(false);
  });

  it("leaves a structured and an unreadable page date unchanged", () => {
    const structured = { value: "2025-03-03T00:00:00.000Z", strength: "structured" } as const;
    expect(manualPageDate([EVENT], structured)).toBe(structured);
    expect(manualPageDate([EVENT], PAGE_DATE_UNAVAILABLE)).toBe(PAGE_DATE_UNAVAILABLE);
  });
});

describe("page blocks (#595)", () => {
  it("htmlBlocks keeps inline text together and drops headings, lists and quotes", () => {
    const html =
      "<header><h1>Study <b>Published</b></h1><p>By <a href='/j'>Jane</a><!-- --> &middot; <time>May 1</time></p></header>" +
      "<ul><li>One<ul><li>Two</li></ul></li></ul><blockquote><p>Quote</p></blockquote><div>Body</div>";
    expect(htmlBlocks(html)).toEqual(["By Jane · May 1", "Body"]);
  });

  it("textBlocks joins a wrapped paragraph and drops headings, lists and quotes", () => {
    const text = "# Title\n**Published** May 1\n\nStudy\nPublished May 2\n\n- One\n\n1. Two\n\n> Quote\n\nFlat";
    expect(textBlocks(text)).toEqual(["Published May 1", "Study Published May 2", "Flat"]);
  });
});
