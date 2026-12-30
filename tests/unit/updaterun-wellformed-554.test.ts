import { describe, expect, it, vi } from "vitest";

/**
 * Why: #554 — an uncut provider error.message can carry a lone UTF-16
 * surrogate. It reaches automated_ingestion_runs.error_log and the
 * candidate_outcomes reason (jsonb); Postgres rejects the UPDATE and the run
 * row stays `running`. The per-cut fixes (#537, #550, #552) do not cover an
 * uncut source.
 * What: Drives the real runDailyDiscovery with one candidate whose insert
 * throws "boom \ud83d upstream". A fake getDb() records every `set()` payload. Asserts
 * the error reached the in-memory errors and outcome, and that every string
 * written to errorLog and candidateOutcomes, at any depth, is well formed.
 * Test: `npx vitest run tests/unit/updaterun-wellformed-554.test.ts`. No network, no DB.
 */

const RUN_ID = "run-554";

const db = vi.hoisted(() => ({ writes: [] as Record<string, unknown>[] }));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: RUN_ID }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => {
        db.writes.push(data);
        return {
          where: () => ({ returning: async () => [{ id: RUN_ID, status: "running", ...data }] }),
        };
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: "running" }]),
          then: (resolve: (value: unknown[]) => void) => resolve([]),
        }),
      }),
    }),
  }),
}));

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";

// The lone surrogate sits mid-string, so the outcome-reason cut (#550) keeps it.
const LONE_SURROGATE_MESSAGE = "boom \ud83d upstream";

function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, out);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      stringsIn(item, out);
    }
  }
  return out;
}

describe("updateRun writes well-formed jsonb strings (#554)", () => {
  it("replaces a lone surrogate from an uncut provider error before the run-row write", async () => {
    const service = new AutomatedIngestionService();
    const internal = service as unknown as Record<string, unknown>;
    internal._tavilySearchService = {
      isConfigured: () => true,
      searchAINews: vi.fn().mockResolvedValue([
        {
          title: "Coding agent ships release",
          url: "https://example.com/story-554",
          description: "Discovery fixture.",
          source: "example.com",
          publishedDate: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          // Long enough that no extraction or teaser fetch runs.
          content: "A vendor shipped a coding agent release with background tasks and review. ".repeat(12),
          score: 0.9,
          discoveredVia: "window" as const,
        },
      ]),
    };
    internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
    internal._articleQualityService = { batchAssess: vi.fn() };
    internal._articleIngestionService = {
      ingestArticle: vi.fn().mockRejectedValue(new Error(LONE_SURROGATE_MESSAGE)),
    };

    const result = await service.runDailyDiscovery({ skipQualityCheck: true, maxArticles: 5 });

    // The path was exercised: the raw message is in memory, unrepaired.
    expect(result.errors.some((e) => e.includes(LONE_SURROGATE_MESSAGE))).toBe(true);
    expect(result.candidateOutcomes.some((o) => o.reason === LONE_SURROGATE_MESSAGE)).toBe(true);

    const errorLogWrites = db.writes.filter((w) => w.errorLog !== undefined);
    const outcomeWrites = db.writes.filter((w) => w.candidateOutcomes !== undefined);
    expect(errorLogWrites.length).toBeGreaterThan(0);
    expect(outcomeWrites.length).toBeGreaterThan(0);
    for (const write of [...errorLogWrites, ...outcomeWrites]) {
      for (const s of stringsIn([write.errorLog, write.candidateOutcomes])) {
        expect(s.isWellFormed(), JSON.stringify(s)).toBe(true);
      }
    }
    const lastLog = errorLogWrites[errorLogWrites.length - 1]!.errorLog as string[];
    expect(lastLog.some((e) => e.includes("boom \ufffd upstream"))).toBe(true);
  });
});
