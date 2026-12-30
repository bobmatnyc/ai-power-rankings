import { describe, expect, it } from "vitest";
import {
  buildRejectedCandidateLog,
  REJECTED_LOG_MAX_BYTES,
  REJECTED_LOG_MAX_ENTRIES,
  REJECTED_LOG_TITLE_MAX,
  type RejectedOutcomeInput,
} from "../../lib/services/rejected-candidate-log";
import { buildRunSummary, emptyRunCounts, pickIntakeCounts } from "../../lib/services/ingestion-run-summary";
import { PASS_STAGES, type DiscoveryPassStats } from "../../lib/services/discovery-pass-funnel";

/**
 * Why: #516 A2/A3 need each rejected candidate's title, host, scores, reason and pass in the
 * production log, which keeps one line of about 4 KB.
 * What: The structure is bounded to 40 entries, 120-character titles and 3500 JSON bytes (tail
 * entries dropped and counted in `omitted`); it carries no URL path and no assessor rationale. The
 * Run summary line, with the new per-pass and intake fields, stays under 4 KB for a four-pass run.
 * Test: `npx vitest run tests/unit/rejected-candidate-log-516.test.ts`.
 */

const quality = (i: number, title = `Candidate headline number ${i}`): RejectedOutcomeInput => ({
  url: `https://site${i}.example.com/secret/path/${i}`,
  outcome: "quality_rejected",
  reason: "RATIONALE: the page body says the product launches next week",
  title,
  discoveryPass: "primary",
  discoveredVia: "window",
  relevanceScore: 3,
  averageScore: 4.3333333,
});

describe("buildRejectedCandidateLog", () => {
  it("carries title, host, pass, scores and a threshold code, and no URL path or rationale", () => {
    const { entries } = buildRejectedCandidateLog([quality(1)]);
    expect(entries).toEqual([
      {
        title: "Candidate headline number 1",
        host: "site1.example.com",
        pass: "primary",
        outcome: "quality",
        reason: "both_low",
        relevance: 3,
        average: 4.3,
      },
    ]);
    const text = JSON.stringify(entries);
    expect(text).not.toContain("secret");
    expect(text).not.toContain("RATIONALE");
  });

  it("includes off-topic and stale drops with their fixed reasons, and skips outcomes that are not rejections", () => {
    const { entries, total } = buildRejectedCandidateLog([
      { url: "https://a.example/x", outcome: "skipped_off_topic", reason: "not_coding_scoped", title: "T", discoveredVia: "recency" },
      { url: "https://a.example/y", outcome: "skipped_stale", reason: "stale_article_date: page date 2026-01-30 outside 14d window (before assessment)", title: "U", discoveryPass: "vendor" },
      { url: "https://a.example/z", outcome: "ingested", title: "kept" },
    ]);
    expect(total).toBe(2);
    expect(entries.map((e) => [e.pass, e.outcome, e.reason.startsWith("stale_article_date") ? "stale_article_date" : e.reason])).toEqual([
      ["recency", "off_topic", "not_coding_scoped"],
      ["vendor", "stale", "stale_article_date"],
    ]);
  });

  it("cuts a title to 120 characters", () => {
    const { entries } = buildRejectedCandidateLog([quality(1, "x".repeat(400))]);
    expect(entries[0]?.title).toHaveLength(REJECTED_LOG_TITLE_MAX);
  });

  it("caps at 40 entries and fits the byte budget with worst-case multibyte titles; `omitted` counts the rest", () => {
    const worst = Array.from({ length: 60 }, (_, i) => quality(i, "界".repeat(REJECTED_LOG_TITLE_MAX)));
    const { entries, omitted, total } = buildRejectedCandidateLog(worst);
    expect(entries.length).toBeLessThanOrEqual(REJECTED_LOG_MAX_ENTRIES);
    expect(Buffer.byteLength(JSON.stringify(entries), "utf8")).toBeLessThanOrEqual(REJECTED_LOG_MAX_BYTES);
    expect(total).toBe(60);
    expect(entries.length + omitted).toBe(60);
    expect(omitted).toBeGreaterThan(20);
  });

  it("keeps every entry of a 20-candidate run with ordinary titles", () => {
    const run = Array.from({ length: 20 }, (_, i) => quality(i, "Anthropic announces new voice features, days after launch - CNBC"));
    expect(buildRejectedCandidateLog(run).omitted).toBe(0);
  });
});

describe("Run summary line size with the #516 fields", () => {
  it("stays under 4 KB for a four-pass run that added 2 articles", () => {
    const stats = (results: number): DiscoveryPassStats => ({
      results,
      discovered: 10,
      queryGroup: "37/38",
      domainGroup: "1/2",
      ...(Object.fromEntries(PASS_STAGES.map((stage) => [stage, 12])) as Record<(typeof PASS_STAGES)[number], number>),
    });
    const counts = {
      ...emptyRunCounts(),
      ...pickIntakeCounts(emptyRunCounts()),
      passes: { recency: stats(10), primary: stats(15), vendor: stats(10), supplementary: stats(10) },
      addedArticles: [0, 1].map((i) => ({
        id: "7d77d92b-c6cb-4bc4-b5f2-df113677f4b8",
        slug: "redefining-the-ide-jetbrains-brings-code-intelligence-to-agents-and-every-editor",
        publishedDate: "2026-12-15T00:00:00.000Z",
        dateSource: "article",
        domain: `blog${i}.jetbrains.com`,
      })),
    };
    const line = JSON.stringify(
      buildRunSummary({ runId: "583cf0c8-981b-439d-928a-ecba40bd7012", status: "completed", errors: [], durationMs: 86652, dryRun: false }, counts)
    );
    expect(Buffer.byteLength(line, "utf8")).toBeLessThan(4096);
  });
});
