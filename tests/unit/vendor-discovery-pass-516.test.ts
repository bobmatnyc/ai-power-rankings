/**
 * Vendor discovery pass request shape (#516).
 *
 * Why: the vendor pass sent topic "news" over vendor blogs and returned about 1
 * result per run. These tests pin the replacement: topic "general", a
 * start_date window with filter_by_published_date, and a daily vendor domain
 * group, still one basic-depth Tavily call with max_results 10.
 * What: unit checks of lib/services/vendor-discovery-pass.ts, plus the request
 * body TavilySearchService sends for the vendor pass. No network, no database.
 * Test: `npx vitest run tests/unit/vendor-discovery-pass-516.test.ts`.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: async () => [{ name: "Cursor" }, { name: "Devin" }] }) }),
  }),
}));

import { NEWS_INCLUDE_DOMAINS, TOOL_VENDOR_DOMAINS } from "../../lib/services/discovery-domains";
import { VENDOR_RELEASE_QUERY } from "../../lib/services/discovery-queries";
import { TavilySearchService } from "../../lib/services/tavily-search.service";
import {
  buildVendorPassRequest,
  VENDOR_DOMAIN_GROUPS,
  vendorDomainGroup,
  vendorPassStartDate,
} from "../../lib/services/vendor-discovery-pass";

const NOW = new Date("2026-12-02T06:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const dayAfter = (d: Date, n: number) => new Date(d.getTime() + n * DAY);

describe("vendorDomainGroup (#516)", () => {
  it("splits the vendor list into groups that partition it over consecutive days", () => {
    const groups = Array.from({ length: VENDOR_DOMAIN_GROUPS }, (_, i) =>
      vendorDomainGroup(TOOL_VENDOR_DOMAINS, dayAfter(NOW, i))
    );
    expect(groups.flat().sort()).toEqual([...TOOL_VENDOR_DOMAINS].sort());
    for (const group of groups) {
      expect(group.length).toBeLessThanOrEqual(Math.ceil(TOOL_VENDOR_DOMAINS.length / VENDOR_DOMAIN_GROUPS));
    }
    expect(groups[0]).not.toEqual(groups[1]);
  });

  it("returns the same group for any instant within one UTC day", () => {
    const morning = new Date("2026-12-02T00:00:00.000Z");
    const night = new Date("2026-12-02T23:59:59.999Z");
    expect(vendorDomainGroup(TOOL_VENDOR_DOMAINS, morning)).toEqual(vendorDomainGroup(TOOL_VENDOR_DOMAINS, night));
  });

  it("returns every domain when there is one group or fewer", () => {
    expect(vendorDomainGroup(TOOL_VENDOR_DOMAINS, NOW, 1)).toEqual([...TOOL_VENDOR_DOMAINS]);
    expect(vendorDomainGroup(TOOL_VENDOR_DOMAINS, NOW, 0)).toEqual([...TOOL_VENDOR_DOMAINS]);
  });
});

describe("buildVendorPassRequest (#516)", () => {
  it("uses topic general, the release query and a start_date window that filters undated pages", () => {
    const request = buildVendorPassRequest(NOW, 14);
    expect(request).toEqual({
      query: VENDOR_RELEASE_QUERY,
      includeDomains: vendorDomainGroup(TOOL_VENDOR_DOMAINS, NOW),
      topic: "general",
      startDate: "2026-11-18",
      filterByPublishedDate: true,
    });
  });

  it("searches every vendor domain at least once in any run of `days` consecutive days", () => {
    const days = 7;
    for (let start = 0; start < VENDOR_DOMAIN_GROUPS; start++) {
      const seen = new Set<string>();
      for (let i = 0; i < days; i++) {
        for (const d of buildVendorPassRequest(dayAfter(NOW, start + i), days).includeDomains) seen.add(d);
      }
      expect([...seen].sort()).toEqual([...TOOL_VENDOR_DOMAINS].sort());
    }
  });

  it("sends only vendor domains, never a news publisher", () => {
    const publishers = NEWS_INCLUDE_DOMAINS.filter((d) => !TOOL_VENDOR_DOMAINS.includes(d));
    const domains = buildVendorPassRequest(NOW, 7).includeDomains;
    expect(domains.length).toBeGreaterThan(0);
    expect(domains.filter((d) => publishers.includes(d))).toEqual([]);
  });

  it("searches every vendor domain, with no date filter, when there is no lookback", () => {
    expect(buildVendorPassRequest(NOW)).toEqual({
      query: VENDOR_RELEASE_QUERY,
      includeDomains: [...TOOL_VENDOR_DOMAINS],
      topic: "general",
      filterByPublishedDate: false,
    });
  });

  it("does not rotate when the lookback is shorter than the group count", () => {
    expect(buildVendorPassRequest(NOW, 1).includeDomains).toEqual([...TOOL_VENDOR_DOMAINS]);
    expect(buildVendorPassRequest(NOW, 1).startDate).toBe(vendorPassStartDate(NOW, 1));
  });

  it("computes start_date as a UTC calendar date", () => {
    expect(vendorPassStartDate(new Date("2026-12-02T00:30:00.000Z"), 7)).toBe("2026-11-25");
    expect(vendorPassStartDate(new Date("2026-03-01T12:00:00.000Z"), 1)).toBe("2026-02-28");
  });
});

describe("vendor pass Tavily request body (#516)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends topic general, start_date and filter_by_published_date, no days, in the same 3-call budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ query: "q", results: [], response_time: 0.1 }),
    } as unknown as Response);
    const passes: string[] = [];

    await new TavilySearchService("test-key").searchAINews({
      maxResults: 15,
      searchDepth: "basic",
      topic: "news",
      days: 7,
      includeRecentPass: true,
      includeDomains: [...NEWS_INCLUDE_DOMAINS],
      vendorSupplementaryPass: true,
      onPass: (name) => passes.push(name),
    });

    const bodies = fetchSpy.mock.calls
      .filter((call) => String(call[0]).includes("tavily.com/search"))
      .map((call) => JSON.parse(call[1]?.body as string) as Record<string, unknown>);
    expect(bodies).toHaveLength(3);
    expect(passes).toEqual(["recency", "primary", "vendor"]);
    const vendor = bodies[2];
    expect(vendor).toMatchObject({
      query: VENDOR_RELEASE_QUERY,
      search_depth: "basic",
      max_results: 10,
      topic: "general",
      include_domains: vendorDomainGroup(TOOL_VENDOR_DOMAINS, NOW),
      start_date: "2026-11-25",
      filter_by_published_date: true,
    });
    expect(vendor).not.toHaveProperty("days");
    // The recency and primary passes keep their news-topic request.
    expect(bodies[0]).toMatchObject({ topic: "news", time_range: "day" });
    expect(bodies[1]).toMatchObject({ topic: "news", days: 7 });
    expect(bodies[1]).not.toHaveProperty("start_date");
  });
});
