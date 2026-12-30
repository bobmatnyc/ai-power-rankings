import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #586 — a dry-run preview built its published date with `new Date(value)`. An analyzer
 * date of "2025" parses as 2025-01-01, so the admin saw January 1 for an article whose day is
 * unknown. The insert path (#575) already stores no such date.
 * What: Drives the dry-run branch of `ArticleIngestionService.ingestArticle` and
 * `ArticleDatabaseService.ingestArticle` with a stubbed analyzer and state. A year-only or
 * month-and-year date previews as absent; a full date the text states as its publication date
 * (#595) still previews as that day, also when the search date is year-only.
 * Test: `npx vitest run tests/unit/dry-run-published-date-586.test.ts`. No network, no DB.
 */

vi.mock("server-only", () => ({}));
vi.mock("../../lib/db/connection", () => ({ getDb: () => ({}) }));
vi.mock("../../lib/db/repositories/articles.repository", () => ({
  ArticlesRepository: class {
    create = vi.fn();
    createArticle = vi.fn();
  },
}));

import { ArticleDatabaseService } from "../../lib/services/article-db-service";
import { ArticleIngestionService } from "../../lib/services/article-ingestion.service";

function analysis(publishedDate: string | null) {
  return {
    title: "Cursor adds background agents",
    summary: "Cursor released background agents.",
    rewritten_content: "Cursor released background agents for enterprise teams.",
    source: "The New Stack",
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

function ingestionService(publishedDate: string | null): ArticleIngestionService {
  const service = new ArticleIngestionService();
  Object.defineProperty(service, "_aiAnalyzer", { value: { analyzeContent: async () => analysis(publishedDate) } });
  Object.defineProperty(service, "getCurrentState", {
    value: async () => ({ currentRankings: [], existingTools: [], existingCompanies: [] }),
  });
  return service;
}

function databaseService(publishedDate: string | null): ArticleDatabaseService {
  const service = new ArticleDatabaseService();
  Object.defineProperty(service, "aiAnalyzer", { value: { analyzeContent: async () => analysis(publishedDate) } });
  for (const name of ["getAllTools", "getCurrentRankings", "getExistingToolNames", "getExistingCompanyNames"]) {
    Object.defineProperty(service, name, { value: async () => [] });
  }
  Object.defineProperty(service, "createRankingsSnapshot", { value: async () => ({}) });
  return service;
}

type Preview = { article: { publishedDate?: Date } };

beforeEach(() => {
  vi.stubEnv("OPENROUTER_API_KEY", "test-key"); // the analyzer is replaced; nothing calls OpenRouter
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("dry-run preview date (#586)", () => {
  // #595: the text states the day the date parser makes up, so only the year-only rule can refuse it.
  it.each([
    ["2025", "January 1, 2025"],
    ["April 2025", "April 1, 2025"],
    ["ਅਪ੍ਰੈਲ 2025", "January 1, 2025"],
  ])(
    "ArticleIngestionService previews %s as no date, not %s",
    async (value, madeUp) => {
      const result = (await ingestionService(value).ingestArticle({ type: "text", input: `Published ${madeUp}`, dryRun: true })) as Preview;
      expect(result.article.publishedDate).toBeUndefined();
    }
  );

  it("ArticleIngestionService still previews a full date", async () => {
    const result = (await ingestionService("2026-12-01").ingestArticle({ type: "text", input: "Published December 1, 2026", dryRun: true })) as Preview;
    expect(result.article.publishedDate?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it.each([
    ["2025", "January 1, 2025"],
    ["April 2025", "April 1, 2025"],
  ])("ArticleDatabaseService previews %s as no date, not %s", async (value, madeUp) => {
    const result = (await databaseService(value).ingestArticle({ type: "text", input: `Published ${madeUp}`, dryRun: true })) as Preview;
    expect(result.article.publishedDate).toBeUndefined();
  });

  it("ArticleDatabaseService skips a year-only search date for a full analyzer date", async () => {
    const result = (await databaseService("2026-12-01").ingestArticle({
      type: "text",
      input: "Published December 1, 2026",
      dryRun: true,
      metadata: { publishedDate: "2025" },
    })) as Preview;
    expect(result.article.publishedDate?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("ArticleDatabaseService still previews a full search date over an analyzer date the text does not state", async () => {
    const result = (await databaseService("2026-12-01").ingestArticle({
      type: "text",
      input: "body",
      dryRun: true,
      metadata: { publishedDate: "2026-11-30" },
    })) as Preview;
    expect(result.article.publishedDate?.toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });
});
