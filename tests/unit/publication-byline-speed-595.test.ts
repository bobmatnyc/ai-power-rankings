import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #595 — a byline block with many times of day, and a page of unclosed comments, each kept the
 * byline reader busy for seconds to minutes, and the automated run built the blocks as well.
 * What: Reads hostile pages under a hard limit (`vm` stops the call, so a slow version fails
 * instead of hanging), and asserts an automated ingest never calls the byline reader.
 * Test: `npx vitest run tests/unit/publication-byline-speed-595.test.ts`. No network, no DB.
 */

const repo = vi.hoisted(() => ({ createArticle: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../../lib/db/connection", () => ({ getDb: () => ({}) }));
vi.mock("../../lib/db/repositories/articles.repository", () => ({
  ArticlesRepository: class {
    generateUniqueSlug = vi.fn(async () => "claude-code-101");
    createArticle = repo.createArticle;
    createProcessingLog = vi.fn(async () => ({ id: "log-1" }));
    updateArticle = vi.fn();
    updateProcessingLog = vi.fn();
  },
}));

import { ArticleDatabaseService } from "../../lib/services/article-db-service";
import { ArticleIngestionService } from "../../lib/services/article-ingestion.service";
import { jinaReaderService } from "../../lib/services/jina-reader.service";
import { pageHtmlCache } from "../../lib/services/page-html-cache";
import * as byline from "../../lib/services/publication-byline";

const LIMIT_MS = 2_000;
const BLOCK_LIMIT_MS = 500; // one block of under 200 characters takes about 1 ms
const TWO_MB = 2_000_000;

/** Runs `read` and returns its result; throws when it takes longer than `timeout` ms. */
function inTime<T>(read: () => T, timeout = LIMIT_MS): T {
  return runInNewContext("read()", { read }, { timeout }) as T;
}
const fill = (part: string, length: number) => part.repeat(Math.floor(length / part.length));

/** `count` times of day: 9:00 9:30 10:00 … */
const times = (count: number) =>
  Array.from({ length: count }, (_, i) => `${9 + (Math.floor(i / 2) % 13)}:${i % 2 ? "30" : "00"}`).join(" ");

describe("hostile pages are read in linear time (#595)", () => {
  it.each([
    ["times 9:00 to 21:00", times(25)],
    ["34 short times", fill("9:00 ", 170)],
    ["times with PM.", fill("9:00 PM. ", 162)],
  ])("refuses a byline block with %s", (_label, hours) => {
    const block = `Published January 1, 2025 ${hours} Go`;
    expect(block.length).toBeLessThan(200); // a longer block is body text and is not matched
    expect(inTime(() => byline.pageStatesPublicationDate([block], "2025-01-01"), BLOCK_LIMIT_MS)).toBe(false);
  });

  it.each([
    ["hyphens after a name", `By A${"-".repeat(180)}1`, false],
    ["hyphens after a label", `Published by a${"-".repeat(180)}!`, false],
    ["Ukrainian bylines", "Опубліковано: 1 січня 2025 р.", true],
  ])("reads a 10 MB page of blocks with %s", (_label, block, expected) => {
    const blocks = Array<string>(Math.floor(10_000_000 / (block.length + 7))).fill(block); // 7: <p></p>
    expect(inTime(() => byline.pageStatesPublicationDate(blocks, "2025-01-01"))).toBe(expected);
  });

  it("reads a page of unclosed comments", () => {
    expect(inTime(() => byline.htmlBlocks(fill("<!-- >", TWO_MB)))).toHaveLength(1);
  });

  it("reads a page of unclosed tags", () => {
    expect(inTime(() => byline.htmlBlocks(fill("<a ", TWO_MB)))).toHaveLength(1);
  });

  it("reads a text of blank lines", () => {
    expect(inTime(() => byline.textBlocks(`${"\n".repeat(TWO_MB)}End`))).toEqual(["End"]);
  });

  it.each([
    ["times", (n: number) => ` ${times(n / 5)} Register`],
    ["times with PM.", (n: number) => `${fill(" 9:00 PM.", n)} Register`],
    ["authors", (n: number) => `${fill(" by Aby B", n)} register`],
    ["one long name", (n: number) => ` by A${"-".repeat(n)}!`],
    ["separators", (n: number) => `${" ".repeat(n)}!`],
    ["digits", (n: number) => ` 9:00${"1".repeat(n)}!`],
  ])("matches a long byline end of %s", (_label, end) => {
    expect(inTime(() => byline.isBylineEnd(end(40_000)))).toBe(false);
  });
});

describe("byline items are matched one at a time (#595)", () => {
  it.each([
    [" by Jane Doe Updated March 3", true],
    [" 9.00.30 min read", true],
    [" 9:00 A.M. UTC · 5 min read · News.", true],
    ["", true],
    [" 9:00 ·", false],
    [" by Jane Doe Smith Lee Kim", false],
  ])("reads %j as a byline end: %s", (end, expected) => {
    expect(byline.isBylineEnd(end)).toBe(expected);
  });
});

describe("only a manual ingest builds the blocks (#595)", () => {
  const URL = "https://academy.claude.com/courses/claude-code-101";
  const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const prose = "AI coding agents change what it means to write software, one focused session at a time. ".repeat(12);

  beforeEach(() => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key"); // the analyzer is replaced; nothing calls OpenRouter
    for (const name of ["getAllTools", "getCurrentRankings", "getExistingToolNames", "getExistingCompanyNames"]) {
      vi.spyOn(ArticleDatabaseService.prototype as never, name as never).mockResolvedValue([] as never);
    }
    vi.spyOn(ArticleDatabaseService.prototype as never, "createRankingsSnapshot" as never).mockResolvedValue({} as never);
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation(() => undefined);
    }
    repo.createArticle.mockReset().mockImplementation(async () => ({ id: "article-1" }));
  });
  afterEach(() => {
    pageHtmlCache.take(URL);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** Ingests one page as a dry run and for real; returns how often each byline function ran. */
  async function calls(reader: string, automated: boolean) {
    const spies = (["htmlBlocks", "textBlocks", "pageStatesPublicationDate", "manualPageDate"] as const).map((name) =>
      vi.spyOn(byline, name)
    );
    vi.spyOn(jinaReaderService, "isAvailable").mockReturnValue(reader === "Jina");
    vi.spyOn(jinaReaderService, "fetchArticle").mockResolvedValue({
      content: `Published ${day}\n\n${prose}`,
      metadata: { title: "Claude Code 101", pagePublishedTime: day },
    } as never);
    const service = new ArticleIngestionService();
    const analysis = {
      title: "Claude Code 101", summary: "A course.", source: "Claude Academy", published_date: day, tags: [],
      tool_mentions: [], company_mentions: [], overall_sentiment: 0, importance_score: 5, key_insights: [],
    };
    Object.defineProperty(service, "_aiAnalyzer", { value: { analyzeContent: async () => analysis } });
    Object.defineProperty(service, "getCurrentState", {
      value: async () => ({ currentRankings: [], existingTools: [], existingCompanies: [] }),
    });
    const metadata = automated
      ? { isAutoIngested: true, discoveredVia: "window" as const, discoveredAt: new Date().toISOString() }
      : undefined;
    for (const dryRun of [true, false]) {
      pageHtmlCache.put(URL, `<main><p>Published ${day}</p><p>${prose}</p></main>`);
      await service.ingestArticle({ type: "url", input: URL, metadata, dryRun });
    }
    expect(repo.createArticle.mock.calls[0]![0].publishedDate).toEqual(new Date(day));
    return spies.map((spy) => spy.mock.calls.length);
  }

  it.each(["HTML", "Jina"])("an automated ingest through the %s reader runs none of it", async (reader) => {
    expect(await calls(reader, true)).toEqual([0, 0, 0, 0]);
  });

  it.each(["HTML", "Jina"])("a manual ingest through the %s reader does", async (reader) => {
    const [html, text, states, page] = await calls(reader, false);
    expect({ blocks: html + text, states, page }).toEqual({ blocks: 2, states: 2, page: 2 });
  });
});
