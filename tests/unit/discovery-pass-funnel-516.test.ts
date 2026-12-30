/**
 * Per-pass discovery funnel (#516).
 *
 * Why: production keeps only the warn-level Run summary, so the per-pass
 * `DISCOVERY_PASS` info lines never survive, and yield could not be traced to
 * a pass.
 * What: checks the funnel's attribution and stage counts on its own, then
 * drives the REAL TavilySearchService (fetch faked per pass) through the daily
 * pipeline: three passes, one of which returns 0, with an overlap, a stale, a
 * URL-duplicate and a previously rejected candidate. It checks the Run summary's
 * `passes`, the persisted run_counts copy, and that no URL or title leaks. The
 * error arm poisons one stage list and checks the run is unchanged and a warn
 * line names the failure. No network, no database.
 * Test: `npx vitest run tests/unit/discovery-pass-funnel-516.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = new Date("2026-12-06T06:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const url = (pass: string, i: number): string => `https://${pass}-${i}.example.com/PATH_MARKER`;

const state = vi.hoisted(() => ({
  setPayloads: [] as Record<string, unknown>[],
  /** When true, the funnel's `candidates` list gets one item whose URL read throws. */
  poison: false,
}));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-516-passes" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            state.setPayloads.push(data);
            return [{ id: "run-516-passes", status: "running", ...data }];
          },
        }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          const rows = (): unknown[] => {
            if (!fields) return [];
            if ("name" in fields) return [{ name: "Claude Code" }, { name: "Cursor" }];
            // checkDuplicates: primary-3 is already ingested.
            if ("sourceUrl" in fields) return [{ sourceUrl: "https://primary-3.example.com/PATH_MARKER" }];
            // getRecentlyRejectedUrls: primary-4 was quality_rejected yesterday.
            if ("candidateOutcomes" in fields) {
              return [
                {
                  createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
                  candidateOutcomes: [
                    { outcome: "quality_rejected", url: "https://primary-4.example.com/PATH_MARKER" },
                  ],
                },
              ];
            }
            return [];
          };
          return {
            orderBy: () => Promise.resolve(rows()),
            limit: () => Promise.resolve([{ status: "running" }]),
            then: (resolve: (value: unknown[]) => void) => resolve(rows()),
          };
        },
      }),
    }),
  }),
}));

// #516: the error arm feeds the REAL funnel a poisoned list; its own catch must absorb it.
vi.mock("../../lib/services/discovery-pass-funnel", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/services/discovery-pass-funnel")>();
  class PoisonableFunnel extends mod.DiscoveryPassFunnel {
    override count(stage: import("../../lib/services/discovery-pass-funnel").PassStage, items: readonly { url: string }[]): void {
      const poisoned = {
        get url(): string {
          throw new TypeError("https://leak.example/URL_MARKER");
        },
      };
      super.count(stage, state.poison && stage === "candidates" ? [...items, poisoned] : items);
    }
  }
  return { ...mod, DiscoveryPassFunnel: PoisonableFunnel };
});

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { TavilySearchService } from "../../lib/services/tavily-search.service";
import { VENDOR_RELEASE_QUERY, buildToolAnchoredQueries, buildToolAnchoredQueryPlan } from "../../lib/services/discovery-queries";
import { vendorDomainGroupId } from "../../lib/services/vendor-discovery-pass";
import {
  DiscoveryPassFunnel,
  PASS_FUNNEL_FAILED_MSG,
  type DiscoveryPassStatsByPass,
} from "../../lib/services/discovery-pass-funnel";
import { RUN_SUMMARY_MSG } from "../../lib/services/ingestion-run-summary";
import { loggers } from "../../lib/logger";

const CONTENT = "A coding agent release with background tasks and code review. ".repeat(12);
const TITLES: Record<string, string> = {
  "recency-0": "Zephyr compiler gains incremental builds TITLE_MARKER",
  "recency-1": "Quasar editor adds pair programming mode TITLE_MARKER",
  "primary-1": "Nimbus terminal ships vector search for developers TITLE_MARKER",
  "primary-2": "Orion debugger exits beta TITLE_MARKER",
  "primary-3": "Pulsar linter supports monorepos for developers TITLE_MARKER",
  "primary-4": "Vortex agent learns database migrations for developers TITLE_MARKER",
};

function item(pass: string, i: number, ageDays = 1) {
  return {
    title: TITLES[`${pass}-${i}`],
    url: url(pass, i),
    content: CONTENT,
    score: 0.9,
    published_date: new Date(NOW.getTime() - ageDays * DAY_MS).toISOString(),
  };
}

/** recency 2, primary 5 (one overlaps recency-0, one stale, one duplicate, one rejected before), vendor 0. */
const PASS_RESULTS = {
  recency: [item("recency", 0), item("recency", 1)],
  primary: [
    { ...item("recency", 0), title: "Zephyr compiler gains incremental builds TITLE_MARKER" },
    item("primary", 1),
    item("primary", 2, 60),
    item("primary", 3),
    item("primary", 4),
  ],
  vendor: [],
};

function passOf(body: Record<string, unknown>): keyof typeof PASS_RESULTS {
  if (body["time_range"] === "day") return "recency";
  return body["query"] === VENDOR_RELEASE_QUERY ? "vendor" : "primary";
}

function fakeTavily() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
    if (!String(target).includes("tavily.com/search")) throw new Error(`unexpected fetch ${String(target)}`);
    const pass = passOf(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return {
      ok: true,
      json: async () => ({ query: "q", results: PASS_RESULTS[pass], response_time: 0.1 }),
    } as unknown as Response;
  });
}

function newService() {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = new TavilySearchService("test-key");
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  internal._articleQualityService = {
    // Only recency-1 passes.
    batchAssess: vi.fn(async (items: Array<{ url: string }>) =>
      items.map((a) => {
        const pass = a.url.includes("recency-1");
        return {
          shouldIngest: pass,
          qualityScore: pass ? 9 : 3,
          relevanceScore: pass ? 9 : 3,
          credibilityScore: pass ? 9 : 3,
          reasoning: "fixture",
          estimatedCost: 0,
        };
      })
    ),
  };
  internal._articleIngestionService = {
    ingestArticle: vi.fn(async () => ({ id: "article-516", slug: "slug-516", rankingChangesApplied: 0 })),
  };
  return service;
}

function summaryOf(warn: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  const call = warn.mock.calls.find((c) => c[0] === RUN_SUMMARY_MSG);
  if (!call) throw new Error("no Run summary line");
  return call[1] as Record<string, unknown>;
}

function persistedRunCounts(): Record<string, unknown> | undefined {
  const final = state.setPayloads.filter((p) => p.candidateOutcomes !== undefined).at(-1);
  return (final?.candidateOutcomes as Array<Record<string, unknown>> | undefined)?.[0];
}

/** A shallow copy of `obj` without `keys`. */
function omit<T extends object>(obj: T, ...keys: string[]): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k))) as Partial<T>;
}

const zeroStages = {
  discovered: 0,
  droppedIndexPage: 0, // #537
  droppedOffTopic: 0, // #537
  vendorDomain: 0, // #516
  namesTrackedTool: 0,
  a2Denominator: 0,
  stale: 0,
  staleBeforeAssessment: 0,
  staleAtInsert: 0,
  candidates: 0,
  urlDuplicates: 0,
  previouslyRejected: 0,
  assessed: 0,
  passed: 0,
  rejected: 0,
};

describe("DiscoveryPassFunnel (#516)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("credits each merged result to the pass that created it and counts stages per pass", () => {
    const counts: { passes?: DiscoveryPassStatsByPass } = {};
    const funnel = new DiscoveryPassFunnel(counts);
    const r0 = { url: "u0" };
    const r1 = { url: "u1" };
    const p0 = { url: "u0" }; // same URL as r0; the merge keeps r0
    const p1 = { url: "u2" };

    funnel.notePass("recency", 2, { queryGroup: "3/9", results: [r0, r1] });
    funnel.notePass("primary", 2, { queryGroup: "3/9", results: [p0, p1] });
    funnel.notePass("vendor", 0, { domainGroup: "1/2", results: [] });
    funnel.attribute([r0, r1, p1]);
    funnel.count("candidates", [{ url: "u0" }, { url: "u2" }]);
    funnel.count("assessed", [{ url: "u0" }, { url: "u2" }]);
    funnel.count("passed", [{ url: "u2" }]);
    funnel.count("rejected", [{ url: "u0" }]);

    expect(counts.passes).toEqual({
      recency: { ...zeroStages, results: 2, queryGroup: "3/9", discovered: 2, candidates: 1, assessed: 1, rejected: 1 },
      primary: { ...zeroStages, results: 2, queryGroup: "3/9", discovered: 1, candidates: 1, assessed: 1, passed: 1 },
      vendor: { ...zeroStages, results: 0, domainGroup: "1/2" },
    });
  });

  it("records a pass that threw as results null, and an unclaimed candidate as unattributed", () => {
    const counts: { passes?: DiscoveryPassStatsByPass } = {};
    const funnel = new DiscoveryPassFunnel(counts);

    funnel.notePass("recency", null, { queryGroup: "0/4" });
    funnel.attribute([{ url: "orphan" }]);

    expect(counts.passes).toEqual({
      recency: { ...zeroStages, results: null, queryGroup: "0/4" },
      unattributed: { ...zeroStages, results: null, discovered: 1 },
    });
  });

  it("records nothing when no pass reported, so the run keeps its pre-#516 shape", () => {
    const counts: { passes?: DiscoveryPassStatsByPass } = {};
    const funnel = new DiscoveryPassFunnel(counts);

    funnel.attribute([{ url: "u0" }]);
    funnel.count("candidates", [{ url: "u0" }]);

    expect(counts).toEqual({});
    expect(funnel.snapshot()).toBeUndefined();
  });

  it("fails open: a throwing stage list is absorbed, logged at warn, and drops every per-pass count", () => {
    const warn = vi.spyOn(loggers.api, "warn");
    const counts: { passes?: DiscoveryPassStatsByPass; discovered: number } = { discovered: 7 };
    const funnel = new DiscoveryPassFunnel(counts);
    funnel.notePass("primary", 1, { results: [] });
    const poisoned = {
      get url(): string {
        throw new TypeError("https://leak.example/URL_MARKER");
      },
    };

    expect(() => funnel.count("stale", [poisoned])).not.toThrow();
    funnel.notePass("vendor", 3, {}); // a no-op once the funnel has failed

    expect(counts).toEqual({ discovered: 7 });
    expect(funnel.snapshot()).toBeUndefined();
    const failures = warn.mock.calls.filter((c) => c[0] === PASS_FUNNEL_FAILED_MSG);
    expect(failures).toEqual([[PASS_FUNNEL_FAILED_MSG, { step: "stale", error: "TypeError" }]]);
  });
});

describe("pass group ids (#516)", () => {
  it("planned queries match buildToolAnchoredQueries and carry a numeric group id only", () => {
    const names = ["Claude Code", "Cursor", "Tabnine", "Qodo", "Replit", "Codeium"];
    const plan = buildToolAnchoredQueryPlan(names, NOW, 2);
    expect(plan.map((p) => p.query)).toEqual(buildToolAnchoredQueries(names, NOW, 2));
    for (const p of plan) expect(p.queryGroup).toMatch(/^\d+\/\d+$/);
    expect(plan[0].queryGroup).not.toBe(plan[1].queryGroup);
  });

  it("vendorDomainGroupId names the rotated group, or 0/1 when every domain is searched", () => {
    expect(vendorDomainGroupId(NOW, 14)).toBe("1/2");
    expect(vendorDomainGroupId(new Date(NOW.getTime() + DAY_MS), 14)).toBe("0/2");
    expect(vendorDomainGroupId(NOW)).toBe("0/1");
    expect(vendorDomainGroupId(NOW, 1)).toBe("0/1");
  });
});

describe("per-pass counts in a daily run (#516)", () => {
  beforeEach(() => {
    state.setPayloads.length = 0;
    state.poison = false;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const EXPECTED_PASSES = {
    recency: {
      ...zeroStages,
      results: 2, // #516: no queryGroup, the recency query is fixed
      discovered: 2,
      a2Denominator: 2, // #516
      candidates: 2,
      assessed: 2,
      passed: 1,
      rejected: 1,
    },
    primary: {
      ...zeroStages,
      results: 5,
      queryGroup: "0/1",
      discovered: 4,
      a2Denominator: 4, // #516
      stale: 1,
      staleBeforeAssessment: 1,
      candidates: 3,
      urlDuplicates: 1,
      previouslyRejected: 1,
      assessed: 1,
      rejected: 1,
    },
    vendor: { ...zeroStages, results: 0, domainGroup: "1/2" },
  };

  it("puts the per-pass counts, including a pass that returned 0, in the Run summary and run_counts", async () => {
    fakeTavily();
    const warn = vi.spyOn(loggers.api, "warn");

    const result = await newService().runDailyDiscovery({ days: 14 });

    expect(result.articlesIngested).toBe(1);
    const summary = summaryOf(warn);
    expect(summary.passes).toEqual(EXPECTED_PASSES);
    // Each stage sums over the passes to the run-level count of the same name.
    const passes = Object.values(summary.passes as Record<string, Record<string, number>>);
    for (const stage of ["discovered", "droppedIndexPage", "droppedOffTopic", "stale", "candidates", "urlDuplicates", "previouslyRejected", "assessed", "rejected"]) {
      expect(passes.reduce((sum, p) => sum + p[stage], 0), stage).toBe(summary[stage]);
    }
    expect(passes.reduce((sum, p) => sum + p.passed, 0)).toBe(summary.passedQuality);
    // #493: counts and group ids only.
    expect(JSON.stringify(summary.passes)).not.toMatch(/MARKER|https?:|Cursor|Claude|AI coding news/);
    // #530 and the other fields are unchanged.
    expect(summary.addedArticles).toEqual([
      expect.objectContaining({ id: "article-516", slug: "slug-516", domain: "recency-1.example.com" }),
    ]);

    const persisted = persistedRunCounts();
    expect(persisted?.["passes"]).toEqual(EXPECTED_PASSES);
    expect(persisted?.["discoveryPasses"]).toEqual({ recency: 2, primary: 5, vendor: 0 });
  });

  it("error arm: a per-pass counting failure leaves the run unchanged and logs a warn line", async () => {
    fakeTavily();
    const cleanWarn = vi.spyOn(loggers.api, "warn");
    const clean = await newService().runDailyDiscovery({ days: 14 });
    const cleanSummary = summaryOf(cleanWarn);
    vi.restoreAllMocks();

    state.setPayloads.length = 0;
    state.poison = true;
    fakeTavily();
    const warn = vi.spyOn(loggers.api, "warn");
    const poisoned = await newService().runDailyDiscovery({ days: 14 });

    // Everything but the per-pass counts themselves is identical.
    const strip = (r: typeof clean) => ({
      ...omit(r, "durationMs"),
      persistedRunCounts: omit(r.persistedRunCounts ?? {}, "passes"),
    });
    expect(clean.persistedRunCounts?.passes).toEqual(EXPECTED_PASSES);
    expect(poisoned.persistedRunCounts).not.toHaveProperty("passes");
    expect(strip(poisoned)).toEqual(strip(clean));
    const summary = summaryOf(warn);
    expect(summary).not.toHaveProperty("passes");
    expect(omit(summary, "durationMs")).toEqual(omit(cleanSummary, "durationMs", "passes"));

    const failures = warn.mock.calls.filter((c) => c[0] === PASS_FUNNEL_FAILED_MSG);
    expect(failures).toEqual([[PASS_FUNNEL_FAILED_MSG, { step: "candidates", error: "TypeError" }]]);
    expect(JSON.stringify(failures)).not.toMatch(/MARKER|https?:/);

    const persisted = persistedRunCounts();
    expect(persisted).not.toHaveProperty("passes");
    expect(persisted?.["discoveryPasses"]).toEqual({ recency: 2, primary: 5, vendor: 0 });
  });
});
