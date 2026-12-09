/**
 * Why: #536 — reading Jina's `data.publishedTime` into `metadata.publishedDate`
 * reached the manual admin analyze route, which copies that field into
 * `published_date` when the LLM finds no date. On 813fa66 the same article was
 * saved dated now(); manual ingest must keep that behaviour.
 * What: drives the analyze route's POST (type "url", `saveAsArticle: true`)
 * with a Jina reply carrying `data.publishedTime` and an LLM reply with an empty
 * `published_date`, and checks the saved and returned date is the fake clock's now.
 * Test: `npx vitest run tests/unit/admin-analyze-jina-date-536.test.ts`. No network, no DB.
 */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.JINA_API_KEY = "test-key-536";
  process.env.OPENROUTER_API_KEY = "test-openrouter-536";
});

const created = vi.hoisted(() => ({ createArticle: vi.fn() }));

vi.mock("../../lib/api-auth", () => ({ requireAdmin: async () => ({ error: null }) }));
vi.mock("../../lib/db/repositories/articles.repository", () => ({
  ArticlesRepository: class {
    createArticle = created.createArticle;
  },
}));
vi.mock("../../lib/services/tool-mention-catalogue", () => ({
  mapToolMentionsToCatalogue: async (mentions: unknown[]) => ({ mentions }),
}));
vi.mock("../../lib/services/provider-usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/services/provider-usage")>()),
  recordCrawlUsage: vi.fn().mockResolvedValue(undefined),
  recordOpenRouterUsage: vi.fn().mockResolvedValue(undefined),
}));

import { POST } from "../../app/api/admin/news/analyze/route";

const NOW = new Date("2026-12-09T12:00:00.000Z");
const PAGE_URL = "https://github.blog/news-insights/product-news/copilot-agents/";

const JINA_REPLY = {
  code: 200,
  status: 20000,
  data: {
    title: "Copilot ships agents",
    url: PAGE_URL,
    content: "GitHub Copilot now runs agents in the editor. ".repeat(10),
    publishedTime: "2025-02-06T17:04:30.000Z",
    metadata: { "og:type": "article", "article:published_time": "2025-02-06T17:04:30.000Z" },
    usage: { tokens: 120 },
  },
};

const LLM_ANALYSIS = {
  title: "Copilot ships agents",
  summary: "Copilot runs agents.",
  source: "GitHub Blog",
  published_date: "", // the LLM found no date
  tool_mentions: [],
  overall_sentiment: 0.2,
  key_topics: [],
  importance_score: 5,
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  created.createArticle.mockReset();
  created.createArticle.mockImplementation(async (a: object) => ({ id: "a1", ...a }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("https://r.jina.ai/")) return new Response(JSON.stringify(JINA_REPLY), { status: 200 });
      if (url.startsWith("https://openrouter.ai/")) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(LLM_ANALYSIS) }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
          { status: 200 }
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    })
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("admin analyze route keeps its pre-#536 date for a Jina page (#536)", () => {
  it("saves now() when the LLM gives no date, even though Jina has data.publishedTime", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/admin/news/analyze", {
        method: "POST",
        body: JSON.stringify({ type: "url", input: PAGE_URL, saveAsArticle: true }),
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { analysis: { published_date: string } };
    expect(body.analysis.published_date).toBe("");
    expect(created.createArticle).toHaveBeenCalledTimes(1);
    expect(created.createArticle.mock.calls[0]![0].publishedDate).toEqual(NOW);
  });
});
