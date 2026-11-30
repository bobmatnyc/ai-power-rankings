/**
 * Per-pass discovery counts (#476).
 *
 * Why: the run summary held one discovered total, so a thin run could not say
 * which pass came back empty. Vercel keeps this project's runtime logs about an
 * hour, and the gap detector reads the 06:00Z run hours later, so the counts are
 * logged once per pass AND persisted in the run_counts entry.
 * What: drives the REAL TavilySearchService (fetch faked per pass) through the
 * daily pipeline and checks one `DISCOVERY_PASS` line per pass, the persisted
 * `discoveryPasses`, the Brave fallback line, and the gap detector's
 * DISCOVERY_PASSES line (counts only, no URL or title). No network, no database.
 * Test: `npx vitest run tests/unit/discovery-pass-counts-476.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ setPayloads: [] as Record<string, unknown>[] }));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-476-passes" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            db.setPayloads.push(data);
            return [{ id: "run-476-passes", status: "running", ...data }];
          },
        }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: "running" }]),
          // loadTrackedToolNames() reads `name`; every other read finds nothing.
          then: (resolve: (value: unknown[]) => void) =>
            resolve(!!fields && "name" in fields ? [{ name: "Claude Code" }, { name: "Cursor" }] : []),
        }),
      }),
    }),
  }),
}));

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { TavilySearchService } from "../../lib/services/tavily-search.service";
import { VENDOR_RELEASE_QUERY } from "../../lib/services/discovery-queries";
import { loggers } from "../../lib/logger";
import { formatDiscoveryPassesLine } from "../../scripts/check-ingestion-gap.mjs";

const PASS_SIZES = { recency: 2, primary: 3, vendor: 1 } as const;

function tavilyResults(pass: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    title: `TITLE_MARKER ${pass} ${i}`,
    url: `https://${pass}-${i}.example.com/PATH_MARKER`,
    content: "A coding agent release with background tasks and code review. ".repeat(12),
    score: 0.9,
    published_date: new Date().toISOString(),
  }));
}

function passOf(body: Record<string, unknown>): keyof typeof PASS_SIZES {
  if (body["time_range"] === "day") return "recency";
  return body["query"] === VENDOR_RELEASE_QUERY ? "vendor" : "primary";
}

function fakeTavily(mode: "ok" | "down") {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (!String(url).includes("tavily.com/search")) throw new Error(`unexpected fetch ${String(url)}`);
    if (mode === "down") {
      return { ok: false, status: 503, text: async () => "unavailable" } as unknown as Response;
    }
    const pass = passOf(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return {
      ok: true,
      json: async () => ({ query: "q", results: tavilyResults(pass, PASS_SIZES[pass]), response_time: 0.1 }),
    } as unknown as Response;
  });
}

function newService(brave: { isAvailable: () => boolean; searchAINews: ReturnType<typeof vi.fn> }) {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = new TavilySearchService("test-key");
  internal._braveSearchService = brave;
  internal._articleQualityService = {
    batchAssess: vi.fn(async (items: unknown[]) =>
      items.map(() => ({
        shouldIngest: false,
        qualityScore: 3,
        relevanceScore: 3,
        credibilityScore: 3,
        reasoning: "fixture",
        estimatedCost: 0,
      }))
    ),
  };
  internal._articleIngestionService = { ingestArticle: vi.fn() };
  return service;
}

function passLines(info: ReturnType<typeof vi.spyOn>): string[] {
  return info.mock.calls.map((call) => String(call[0])).filter((msg) => msg.startsWith("DISCOVERY_PASS "));
}

function persistedRunCounts(): Record<string, unknown> | undefined {
  const final = db.setPayloads.filter((p) => p.candidateOutcomes !== undefined).at(-1);
  return (final?.candidateOutcomes as Array<Record<string, unknown>> | undefined)?.[0];
}

describe("discovery pass counts (#476)", () => {
  beforeEach(() => {
    db.setPayloads.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs one DISCOVERY_PASS line per Tavily pass and persists the counts", async () => {
    fakeTavily("ok");
    const info = vi.spyOn(loggers.api, "info");
    const service = newService({ isAvailable: () => true, searchAINews: vi.fn() });

    await service.runDailyDiscovery({ days: 14 });

    expect(passLines(info)).toEqual([
      "DISCOVERY_PASS pass=recency count=2",
      "DISCOVERY_PASS pass=primary count=3",
      "DISCOVERY_PASS pass=vendor count=1",
    ]);
    const runCounts = persistedRunCounts();
    expect(runCounts?.["outcome"]).toBe("run_counts");
    expect(runCounts?.["discoveryPasses"]).toEqual({ recency: 2, primary: 3, vendor: 1 });

    const line = formatDiscoveryPassesLine(db.setPayloads.at(-1)?.candidateOutcomes);
    expect(line).toBe("DISCOVERY_PASSES recency=2 primary=3 vendor=1 brave=n/a");
  });

  it("logs failed Tavily passes and the Brave fallback count", async () => {
    fakeTavily("down");
    const info = vi.spyOn(loggers.api, "info");
    const braveSearch = vi.fn().mockResolvedValue([]);
    const service = newService({ isAvailable: () => true, searchAINews: braveSearch });

    await service.runDailyDiscovery({ days: 14 });

    expect(braveSearch).toHaveBeenCalledTimes(1);
    expect(passLines(info)).toEqual([
      "DISCOVERY_PASS pass=recency count=n/a status=failed",
      "DISCOVERY_PASS pass=primary count=n/a status=failed",
      "DISCOVERY_PASS pass=brave count=0",
    ]);
    expect(persistedRunCounts()?.["discoveryPasses"]).toEqual({ brave: 0 });
    expect(formatDiscoveryPassesLine(db.setPayloads.at(-1)?.candidateOutcomes)).toBe(
      "DISCOVERY_PASSES recency=n/a primary=n/a vendor=n/a brave=0"
    );
  });
});

describe("formatDiscoveryPassesLine (#476)", () => {
  it("prints nothing for a run stored before #476", () => {
    expect(formatDiscoveryPassesLine([{ outcome: "run_counts", teaserExpanded: 1 }])).toBeNull();
    expect(formatDiscoveryPassesLine(null)).toBeNull();
  });

  it("prints counts only, never a URL, title or slug (#493)", () => {
    const line = formatDiscoveryPassesLine([
      { outcome: "run_counts", discoveryPasses: { recency: 4, primary: 9, vendor: 0, brave: 2 } },
      { url: "https://a.example/PATH_MARKER", title: "TITLE_MARKER", outcome: "ingested" },
    ]);

    expect(line).toBe("DISCOVERY_PASSES recency=4 primary=9 vendor=0 brave=2");
    expect(line).not.toMatch(/MARKER|https?:/);
  });
});
