import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #516 AC3 — the recency search repeated the primary pass's rotated tool query.
 * What: Records the request bodies of a daily Tavily run on every day of a rotation cycle: the first
 * search sends RECENCY_RELEASE_QUERY with `time_range: "day"`, the run makes 3 searches, and a recency
 * failure leaves the primary and vendor results.
 * Test: `npx vitest run tests/unit/recency-query-516.test.ts`. No network, no database.
 */

vi.mock("../../lib/services/discovery-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/services/discovery-queries")>()),
  loadTrackedToolNames: async () => ["Claude Code", "GitHub Copilot", "Cursor", "Windsurf", "Devin", "Tabnine"],
}));

import {
  MAX_QUERY_CHARS,
  MAX_QUERY_WORDS,
  RECENCY_RELEASE_QUERY,
  VENDOR_RELEASE_QUERY,
} from "../../lib/services/discovery-queries";
import { TavilySearchService } from "../../lib/services/tavily-search.service";

const OPTIONS = { topic: "news", includeRecentPass: true, vendorSupplementaryPass: true, days: 7 } as const;

function stubTavily(failRecency = false) {
  const bodies: Array<Record<string, unknown>> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (failRecency && body.time_range === "day") throw new Error("recency down");
    const url = `https://news.example/${bodies.length}`;
    return Response.json({ query: "q", results: [{ title: "t", url, content: "c", score: 1 }], response_time: 0.1 });
  });
  return bodies;
}

describe("recency search query (#516)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends one fixed text on every day, never the primary's, in a run of 3 searches", async () => {
    for (let day = 1; day <= 4; day++) {
      vi.setSystemTime(Date.UTC(2026, 11, day, 6));
      const bodies = stubTavily();
      await new TavilySearchService("k").searchAINews(OPTIONS);
      expect(bodies).toHaveLength(3);
      expect(bodies.filter((b) => b.time_range === "day")).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ time_range: "day", query: RECENCY_RELEASE_QUERY });
      expect(bodies[1].query).not.toBe(RECENCY_RELEASE_QUERY);
      vi.restoreAllMocks();
    }
    expect(RECENCY_RELEASE_QUERY).not.toBe(VENDOR_RELEASE_QUERY);
    expect(RECENCY_RELEASE_QUERY.length).toBeLessThanOrEqual(MAX_QUERY_CHARS);
    expect(RECENCY_RELEASE_QUERY.split(/\s+/).length).toBeLessThanOrEqual(MAX_QUERY_WORDS);
  });

  it("error arm: a failed recency search keeps the primary and vendor results", async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 1, 6));
    const bodies = stubTavily(true);
    const results = await new TavilySearchService("k").searchAINews(OPTIONS);
    expect(bodies).toHaveLength(3);
    expect(results.map((r) => r.url)).toEqual(["https://news.example/2", "https://news.example/3"]);
  });
});
