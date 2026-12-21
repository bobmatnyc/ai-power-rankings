/**
 * Vendor-first supplementary discovery pass (#476).
 *
 * Why: after #482 all three Tavily passes sent a rotated 4-tool OR chain over
 * NEWS_INCLUDE_DOMAINS. On days those tools had no news, Tavily filled the
 * slots with generic AI/business stories. The supplementary pass now sends a
 * broad release query restricted to vendor first-party domains.
 * What: fakes the tools read, spies fetch, runs the daily discovery, and
 * checks the three Tavily request bodies. No network, no database.
 * Test: `npx vitest run tests/unit/vendor-pass-476.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Sorted, as loadTrackedToolNames returns them.
const TOOL_NAMES = ["Claude Code", "Cursor", "Devin", "GitHub Copilot", "Tabnine", "Windsurf"];

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: async () => TOOL_NAMES.map((name) => ({ name })),
      }),
    }),
  }),
}));

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { BLOCKED_DOMAINS } from "../../lib/services/blocked-domains.config";
import { NEWS_INCLUDE_DOMAINS, TOOL_VENDOR_DOMAINS } from "../../lib/services/discovery-domains";
import { buildToolAnchoredQueries, DAILY_PROVIDER_WINDOW_DAYS, RECENCY_RELEASE_QUERY } from "../../lib/services/discovery-queries";
import { TavilySearchService } from "../../lib/services/tavily-search.service";
import { UNRESOLVABLE_EXCLUDE_DOMAINS } from "../../lib/services/teaser-detection";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const PUBLISHERS = NEWS_INCLUDE_DOMAINS.filter((d) => !TOOL_VENDOR_DOMAINS.includes(d));

type Body = Record<string, unknown>;

function mockFetchOk() {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    json: async () => ({ query: "q", results: [], response_time: 0.1 }),
  } as unknown as Response);
}

function newService(brave: { isAvailable: () => boolean; searchAINews: ReturnType<typeof vi.fn> }) {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = new TavilySearchService("test-key");
  internal._braveSearchService = brave;
  return service as unknown as {
    discoverArticles(options: { days: number }): Promise<{ provider: string }>;
  };
}

async function dailyTavilyBodies(): Promise<{ raw: string[]; bodies: Body[] }> {
  const fetchSpy = mockFetchOk();
  await newService({ isAvailable: () => false, searchAINews: vi.fn() }).discoverArticles({
    days: DAILY_PROVIDER_WINDOW_DAYS,
  });
  const raw = fetchSpy.mock.calls
    .filter((call) => String(call[0]).includes("tavily.com/search"))
    .map((call) => call[1]?.body as string);
  return { raw, bodies: raw.map((r) => JSON.parse(r) as Body) };
}

describe("daily Tavily discovery passes (#476)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("makes exactly 3 Tavily searches per run", async () => {
    const { bodies } = await dailyTavilyBodies();
    expect(bodies).toHaveLength(3);
  });

  it("supplementary pass searches TOOL_VENDOR_DOMAINS only, no publishers", async () => {
    const supplementary = (await dailyTavilyBodies()).bodies[2];
    const domains = supplementary.include_domains as string[];
    // #516: one rotated vendor group per day (tests/unit/vendor-discovery-pass-516.test.ts).
    expect(domains.length).toBeGreaterThan(0);
    expect(domains.filter((d) => !TOOL_VENDOR_DOMAINS.includes(d))).toEqual([]);
    expect(PUBLISHERS.length).toBeGreaterThan(0);
    expect(domains.filter((d) => PUBLISHERS.includes(d))).toEqual([]);
  });

  it("supplementary pass uses a broad release query, not the rotated tool chain", async () => {
    const supplementary = (await dailyTavilyBodies()).bodies[2];
    const query = supplementary.query as string;
    expect(query).toMatch(/announces|launches|release|changelog|new feature/i);
    expect(query).toMatch(/AI coding|coding agent|developer/i);
    expect(query).not.toContain(" OR ");
    for (const name of TOOL_NAMES) expect(query).not.toContain(`"${name}"`);
    for (const rotated of buildToolAnchoredQueries(TOOL_NAMES, NOW, 2)) expect(query).not.toBe(rotated);
    // #516: topic "general" — Tavily's "news" topic covers mainstream media, not vendor blogs.
    expect(supplementary).toMatchObject({ max_results: 10, search_depth: "basic", topic: "general" });
  });

  // #516: the recency body carries its own fixed query; every other field is as before.
  it("recency and primary request bodies are exact", async () => {
    const { raw } = await dailyTavilyBodies();
    // #516: one rotated query with the vendor pass on, so the slot advances by 1 a day.
    const primaryQuery = buildToolAnchoredQueries(TOOL_NAMES, NOW, 1)[0];
    const common = {
      api_key: "test-key",
      query: primaryQuery,
      search_depth: "basic",
    };
    const recency = { ...common, query: RECENCY_RELEASE_QUERY }; // #516
    const tail = {
      include_answer: false,
      include_raw_content: false,
      topic: "news",
      exclude_domains: [...UNRESOLVABLE_EXCLUDE_DOMAINS],
      include_domains: [...NEWS_INCLUDE_DOMAINS],
    };
    expect(raw[0]).toBe(JSON.stringify({ ...recency, max_results: 10, ...tail, time_range: "day" }));
    expect(raw[1]).toBe(JSON.stringify({ ...common, max_results: 15, ...tail, days: DAILY_PROVIDER_WINDOW_DAYS }));
  });

  it("still falls back to Brave when Tavily fails", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("tavily down"));
    const braveSearch = vi.fn().mockResolvedValue([]);
    const { provider } = await newService({ isAvailable: () => true, searchAINews: braveSearch }).discoverArticles({
      days: DAILY_PROVIDER_WINDOW_DAYS,
    });
    expect(provider).toBe("brave");
    expect(braveSearch).toHaveBeenCalledWith("pd");
  });
});

describe("TOOL_VENDOR_DOMAINS vs BLOCKED_DOMAINS (#476)", () => {
  it("contains no domain the extractor blocks", () => {
    expect(TOOL_VENDOR_DOMAINS.length).toBeGreaterThan(0);
    expect(TOOL_VENDOR_DOMAINS.filter((d) => BLOCKED_DOMAINS.has(d))).toEqual([]);
  });
});
