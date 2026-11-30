import { afterEach, describe, expect, it, vi } from "vitest";
import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { BLOCKED_DOMAINS } from "../../lib/services/blocked-domains.config";
import { NEWS_INCLUDE_DOMAINS } from "../../lib/services/discovery-domains";
import { TavilySearchService } from "../../lib/services/tavily-search.service";

/**
 * Why: #476 — unrestricted Tavily discovery returned off-topic hosts
 * (facebook.com, digg.com, t.co, ...). The daily run must send an allowlist.
 * What: No network; fetch is spied and the request bodies inspected.
 */

describe("NEWS_INCLUDE_DOMAINS (#476)", () => {
  it("is non-empty, de-duplicated, bare hostnames, and holds key vendors", () => {
    expect(NEWS_INCLUDE_DOMAINS.length).toBeGreaterThan(0);
    expect(new Set(NEWS_INCLUDE_DOMAINS).size).toBe(NEWS_INCLUDE_DOMAINS.length);
    for (const domain of NEWS_INCLUDE_DOMAINS) {
      expect(domain).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
      expect(domain).not.toMatch(/^https?:|\/|^www\./);
    }
    for (const vendor of ["github.blog", "anthropic.com", "openai.com", "cursor.com"]) {
      expect(NEWS_INCLUDE_DOMAINS).toContain(vendor);
    }
  });
});

describe("NEWS_INCLUDE_DOMAINS vs BLOCKED_DOMAINS (#476)", () => {
  it("contains no domain the extractor blocks, since those hits are dropped", () => {
    const overlap = NEWS_INCLUDE_DOMAINS.filter((d) => BLOCKED_DOMAINS.has(d));
    expect(overlap).toEqual([]);
  });
});

describe("daily ingestion Tavily request (#476)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // #476: the supplementary pass is vendor-only (tests/unit/vendor-pass-476.test.ts).
  it("carries include_domains equal to NEWS_INCLUDE_DOMAINS on the recency and primary searches", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ query: "q", results: [], response_time: 0.1 }),
    } as unknown as Response);

    const service = new AutomatedIngestionService();
    const internal = service as unknown as Record<string, unknown>;
    internal._tavilySearchService = new TavilySearchService("test-key");
    internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };

    await (
      service as unknown as {
        discoverArticles(options: undefined): Promise<unknown>;
      }
    ).discoverArticles(undefined);

    const bodies = fetchSpy.mock.calls
      .filter((call) => String(call[0]).includes("tavily.com/search"))
      .map((call) => JSON.parse(call[1]?.body as string) as Record<string, unknown>);
    expect(bodies.length).toBe(3);
    for (const body of bodies.slice(0, 2)) {
      expect(body.include_domains).toEqual([...NEWS_INCLUDE_DOMAINS]);
    }
  });
});
