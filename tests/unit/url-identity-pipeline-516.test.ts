import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #516 A5 — the same article returned under another locale, tracking parameter,
 * userinfo or date path was assessed (or inserted) again. One identity now serves the
 * in-run dedup, the duplicate-article check and the rejected-URL memory.
 * What: Runs the pipeline against a fake getDb() and counts assessor calls. Covers the
 * memory on a raw old entry, the in-run pair, the cross-run stored article, userinfo,
 * the stored link staying unchanged, and the memory-read failure branch (fail open, flagged).
 * Test: `npx vitest run tests/unit/url-identity-pipeline-516.test.ts`.
 */

const db = vi.hoisted(() => ({
  priorRuns: [] as Array<{ createdAt: Date; candidateOutcomes: unknown }>,
  storedUrls: [] as string[],
  failRunsRead: false,
}));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-516-id" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({ returning: async () => [{ id: "run-516-id", status: "running", ...data }] }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: "running" }]),
          then: (resolve: (value: unknown[]) => void, reject: (e: unknown) => void) => {
            const keys = Object.keys(fields ?? {}).join();
            if (keys.includes("candidateOutcomes")) {
              return db.failRunsRead ? reject(new Error("runs read failed")) : resolve(db.priorRuns);
            }
            return resolve(keys === "sourceUrl" ? db.storedUrls.map((sourceUrl) => ({ sourceUrl })) : []);
          },
        }),
      }),
    }),
  }),
}));

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { loggers } from "../../lib/logger";
import { REJECTED_CANDIDATES_MSG } from "../../lib/services/rejected-candidate-log";

const HOUR = 60 * 60 * 1000;
function candidate(url: string, title = "Vendor ships a coding agent release") {
  return {
    title,
    url,
    description: "fixture",
    source: new URL(url).hostname,
    publishedDate: new Date(Date.now() - HOUR).toISOString(),
    content: `${title}. ${"An AI coding tool shipped a new release with agent features. ".repeat(12)}`,
    score: 0.9,
    discoveredVia: "window" as const,
  };
}

function setup(results: ReturnType<typeof candidate>[]) {
  const service = new AutomatedIngestionService();
  const batchAssess = vi.fn(async (items: Array<{ url: string }>) =>
    items.map(() => ({
      shouldIngest: false,
      qualityScore: 3,
      relevanceScore: 3,
      credibilityScore: 3,
      reasoning: "off-topic",
      estimatedCost: 0,
    }))
  );
  const ingestArticle = vi.fn(async () => ({ id: "a1" }));
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = { isConfigured: () => true, searchAINews: vi.fn().mockResolvedValue(results) };
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  internal._articleQualityService = { batchAssess };
  internal._articleIngestionService = { ingestArticle };
  return { service, batchAssess, ingestArticle };
}

const assessed = (m: ReturnType<typeof setup>["batchAssess"]): string[] =>
  m.mock.calls.flatMap((call) => (call[0] as Array<{ url: string }>).map((a) => a.url));

const outcomeOf = (r: { candidateOutcomes: Array<{ url: string; outcome: string }> }, url: string) =>
  r.candidateOutcomes.find((o) => o.url === url)?.outcome;

const REJECTED_RAW = "https://openai.com/index/gpt-5-6?src=release";
const REJECTED_VARIANT = "https://openai.com/de-DE/index/gpt-5-6";
const JB_EN = "https://blog.jetbrains.com/blog/2026/12/15/redefining-the-ide-intelligence-delivered-everywhere";
const JB_ZH = "https://blog.jetbrains.com/zh-hans/blog/2026/12/16/redefining-the-ide-intelligence-delivered-everywhere";

function rejectedRun(url: string, outcome = "quality_rejected", reason?: string) {
  return { createdAt: new Date(), candidateOutcomes: [{ url, outcome, ...(reason ? { reason } : {}) }] };
}

describe("one URL identity in the daily pipeline (#516)", () => {
  beforeEach(() => {
    db.priorRuns.length = 0;
    db.storedUrls.length = 0;
    db.failRunsRead = false;
  });

  it("skips a variant of a URL a prior run rejected, matching an old raw entry, and counts the identity-only hit", async () => {
    db.priorRuns.push(rejectedRun(REJECTED_RAW));
    const { service, batchAssess } = setup([candidate(REJECTED_VARIANT), candidate("https://a.example/fresh-coding-agent-news")]);

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(assessed(batchAssess)).toEqual(["https://a.example/fresh-coding-agent-news"]);
    expect(outcomeOf(result, REJECTED_VARIANT)).toBe("skipped_previously_rejected");
    expect(result.persistedRunCounts?.previouslyRejected).toBe(1);
    expect(result.persistedRunCounts?.intake).toMatchObject({
      previouslyRejectedQuality: 1,
      previouslyRejectedStale: 0,
      rememberedByIdentityOnly: 1,
      previouslyRejectedReassessed: 0,
    });
  });

  it("splits previously rejected by reason: stale at insert", async () => {
    db.priorRuns.push(
      rejectedRun(REJECTED_RAW, "skipped_stale", "published_date_rejected: stale_article_date (x)")
    );
    const { service } = setup([candidate(REJECTED_VARIANT)]);

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(result.persistedRunCounts?.intake).toMatchObject({ previouslyRejectedQuality: 0, previouslyRejectedStale: 1 });
  });

  it("assesses the same article once when two URLs name it in one run, keeping the page without a locale prefix", async () => {
    const { service, batchAssess } = setup([candidate(JB_ZH), candidate(JB_EN)]);

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(assessed(batchAssess)).toEqual([JB_EN]);
    expect(outcomeOf(result, JB_ZH)).toBe("skipped_duplicate");
  });

  it("skips a candidate whose article is already stored under another locale and date path", async () => {
    db.storedUrls.push(JB_EN.toLowerCase());
    const { service, batchAssess } = setup([candidate(JB_ZH)]);

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(batchAssess).not.toHaveBeenCalled();
    expect(outcomeOf(result, JB_ZH)).toBe("skipped_duplicate");
  });

  it("removes userinfo before any fetch or assessment", async () => {
    const { service, batchAssess } = setup([candidate("https://press@openai.com/index/chatgpt-for-your-most-ambitious-work")]);

    await service.runDailyDiscovery({ days: 14 });

    expect(assessed(batchAssess)).toEqual(["https://openai.com/index/chatgpt-for-your-most-ambitious-work"]);
  });

  it("hands the insert path the candidate's own URL, not a lowercased or locale-stripped one", async () => {
    const url = "https://Example.com/de-DE/Blog/Agent-Release-Notes";
    const ok = { shouldIngest: true, qualityScore: 9, relevanceScore: 9, credibilityScore: 9, reasoning: "", estimatedCost: 0 };
    const { service, ingestArticle, batchAssess } = setup([candidate(url)]);
    batchAssess.mockImplementation(async (items: Array<{ url: string }>) => items.map(() => ok));

    await service.runDailyDiscovery({ days: 14 });

    expect(ingestArticle).toHaveBeenCalledWith(expect.objectContaining({ input: url }));
  });

  it("fail open: a failed memory read assesses everything and says so in the run counts", async () => {
    db.priorRuns.push(rejectedRun(REJECTED_RAW));
    db.failRunsRead = true;
    const { service, batchAssess } = setup([candidate(REJECTED_RAW)]);

    const result = await service.runDailyDiscovery({ days: 14 });

    expect(assessed(batchAssess)).toEqual([REJECTED_RAW]);
    expect(result.persistedRunCounts?.intake).toMatchObject({ rejectedMemoryReadFailed: true, previouslyRejectedQuality: 0 });
  });

  it("logs one Rejected candidates line with title, host, pass, scores and reason, and no URL path (#516 point 8)", async () => {
    const warn = vi.spyOn(loggers.api, "warn");
    const { service } = setup([candidate("https://a.example/secret-path/coding-agent-news", "Coding agent news")]);

    await service.runDailyDiscovery({ days: 14 });

    const lines = warn.mock.calls.filter((c) => c[0] === REJECTED_CANDIDATES_MSG);
    expect(lines).toHaveLength(1);
    const payload = lines[0]?.[1] as { rejectedCandidates: Array<Record<string, unknown>>; omitted: number };
    expect(payload.rejectedCandidates).toEqual([
      expect.objectContaining({ title: "Coding agent news", host: "a.example", outcome: "quality", reason: "both_low", relevance: 3, average: 3 }),
    ]);
    expect(JSON.stringify(payload)).not.toContain("secret-path");
    warn.mockRestore();
  });
});
