/**
 * Regression coverage for the ingestion gap-detector's yield-aware alerting (issue #105).
 *
 * Why: check-ingestion-gap.mjs used to gate purely on "is there a recent row" — a FAILED
 * run, or a run that completes but ingests 0 articles because OpenRouter credits ran out
 * (2026-07-25) or extraction broke (2026-07-19), still writes a row and looked perfectly
 * healthy to both the GitHub Actions watchdog and the macOS notifier. This test pins the
 * corrected contract — evaluateIngestionRuns() must alert on run-absence, failed status,
 * OpenRouter billing errors, and a zero-yield streak, each tagged with a distinct,
 * greppable ALERT[REASON] — so none of those failure modes can silently regress again.
 *
 * Test: Runs under `npm run test:unit`. Exercises evaluateIngestionRuns() directly with
 * synthetic rows and an injected clock — no database access, no network.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONSECUTIVE_ZERO_YIELD_RUNS,
  FAILED_STATUS,
  MAX_DETAIL_LINES,
  MAX_GAP_HOURS,
  coerceJsonArray,
  errorLogText,
  evaluateIngestionRuns,
  formatRunDetailLines,
  formatRunCountsLine,
  REJECTION_REASON_CODES,
  formatCandidateRejectedLines,
  formatDiagnosticLines,
  parseRunStartedAtInput,
  rejectionReasonCode,
  sourceDomain,
  withRunDetail,
} from "../../scripts/check-ingestion-gap.mjs";

const NOW = new Date("2026-07-31T09:00:00.000Z").getTime();

function runAt(hoursAgo: number, overrides: Partial<Record<string, unknown>> = {}) {
  const startedAt = new Date(NOW - hoursAgo * 60 * 60 * 1000).toISOString();
  return {
    started_at: startedAt,
    status: "completed",
    articles_ingested: 5,
    error_log: [],
    ...overrides,
  };
}

describe("evaluateIngestionRuns", () => {
  it("is healthy (exit 0, no ALERT lines) when the latest run is recent, succeeded, and yielded articles", () => {
    const rows = [runAt(2), runAt(26), runAt(50)];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.lines.some((l) => l.startsWith("ALERT"))).toBe(false);
    expect(result.lines[0]).toMatch(/^OK: /);
  });

  it("alerts ALERT[STALLED] when the latest run is older than MAX_GAP_HOURS", () => {
    const rows = [runAt(MAX_GAP_HOURS + 0.1)];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.lines.some((l) => l.startsWith("ALERT[STALLED]"))).toBe(true);
  });

  it("alerts ALERT[NO_RUNS_EVER] when there are no rows at all", () => {
    const result = evaluateIngestionRuns([], NOW);

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.lines[0]).toMatch(/^ALERT\[NO_RUNS_EVER\]/);
  });

  it("alerts ALERT[RUN_FAILED] when the latest run's status is 'failed', even though it's recent", () => {
    const rows = [runAt(1, { status: FAILED_STATUS, articles_ingested: 0 }), runAt(25), runAt(49)];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.lines.some((l) => l.startsWith("ALERT[RUN_FAILED]"))).toBe(true);
  });

  it("alerts ALERT[OPENROUTER_CREDITS] when error_log contains the OpenRouter insufficient-credits message", () => {
    const rows = [
      runAt(1, {
        status: FAILED_STATUS,
        articles_ingested: 0,
        error_log: ["OpenRouter request failed: 402 insufficient credits"],
      }),
      runAt(25),
      runAt(49),
    ];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.ok).toBe(false);
    expect(result.lines.some((l) => l.startsWith("ALERT[OPENROUTER_CREDITS]"))).toBe(true);
    // Distinct from (and in addition to) the generic failed-run reason, so an operator can
    // tell "billing" apart from "code failure" at a glance.
    expect(result.lines.some((l) => l.startsWith("ALERT[RUN_FAILED]"))).toBe(true);
  });

  // #167: the 2026-10-12 incident's OpenRouter text did not contain "insufficient
  // credits", so OPENROUTER_CREDITS stayed silent and only ZERO_YIELD_STREAK fired.
  it.each([
    "OpenRouter request failed: 402 insufficient credits",
    "OpenRouter generation failed: This request requires more credits, or fewer max_tokens. You requested up to 1000 tokens, but can only afford 648.",
  ])("alerts ALERT[OPENROUTER_CREDITS] for OpenRouter credits text: %s", (text) => {
    const rows = [runAt(1, { status: FAILED_STATUS, articles_ingested: 0, error_log: [text] }), runAt(25), runAt(49)];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.lines.some((l) => l.startsWith("ALERT[OPENROUTER_CREDITS]"))).toBe(true);
  });

  it.each([
    'Tavily API error: 402 - {"detail":{"error":"Your account is currently disabled because of an unpaid pay-as-you-go balance."}}',
    "Failed to fetch article with Jina.ai: Jina.ai API error (402): Payment Required",
    "Jina Reader: 402 InsufficientBalanceError",
  ])("alerts ALERT[PROVIDER_BILLING] for a provider 402 / balance text: %s", (text) => {
    const rows = [runAt(1, { status: FAILED_STATUS, articles_ingested: 0, error_log: [text] }), runAt(25), runAt(49)];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.ok).toBe(false);
    expect(result.lines.some((l) => l.startsWith("ALERT[PROVIDER_BILLING]"))).toBe(true);
  });

  it("raises no billing or credits alert for a 429 rate limit or a URL that merely contains 402", () => {
    const rows = [
      runAt(1, {
        error_log: [
          "Brave Search API error: 429 Request rate limit exceeded",
          "Failed to ingest https://example.com/posts/402: Request timed out",
          // #167: a URL with 402 beside error/status words, and a paywalled site's own 402.
          "Failed to ingest https://example.com/error/402: Request timed out",
          "Failed to ingest https://paywalled.example.com/a: Failed to extract content from URL: Failed to fetch URL: 402 Payment Required",
        ],
      }),
      runAt(25),
      runAt(49),
    ];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.lines.some((l) => l.startsWith("ALERT[PROVIDER_BILLING]"))).toBe(false);
    expect(result.lines.some((l) => l.startsWith("ALERT[OPENROUTER_CREDITS]"))).toBe(false);
  });

  it("alerts ALERT[ZERO_YIELD_STREAK] when the last CONSECUTIVE_ZERO_YIELD_RUNS runs all ingested 0 articles", () => {
    const rows = Array.from({ length: CONSECUTIVE_ZERO_YIELD_RUNS }, (_, i) =>
      runAt((i + 1) * 24, { status: "completed", articles_ingested: 0 })
    );
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.ok).toBe(false);
    expect(result.lines.some((l) => l.startsWith("ALERT[ZERO_YIELD_STREAK]"))).toBe(true);
  });

  it("does NOT alert on a single zero-yield run — one quiet news day is legitimate", () => {
    const rows = [runAt(1, { articles_ingested: 0 }), runAt(25, { articles_ingested: 3 }), runAt(49, { articles_ingested: 2 })];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
  });

  it("does not false-positive the zero-yield streak on a table with fewer than CONSECUTIVE_ZERO_YIELD_RUNS rows", () => {
    // Only one row exists (e.g. right after the table was created) and it's zero-yield;
    // that alone must not be enough to trip ZERO_YIELD_STREAK.
    const rows = [runAt(1, { articles_ingested: 0 })];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.lines.some((l) => l.startsWith("ALERT[ZERO_YIELD_STREAK]"))).toBe(false);
  });
});

/**
 * The gap-detector workflow greps these two lines to decide whether re-triggering the
 * production cron is safe (#134): a row still at 'running' means a previous invocation may
 * be alive, and a LAST_RUN_STARTED that does not move after a fallback call proves the
 * route wrote nothing. Both are a contract with `.github/workflows/cron-gap-detector.yml`,
 * so the exact `KEY=value` shape and the append-not-prepend position are pinned here.
 */
describe("evaluateIngestionRuns — machine-readable state lines (#134)", () => {
  it("appends LAST_STATUS and LAST_RUN_STARTED to a healthy result without displacing the OK line", () => {
    const rows = [runAt(2), runAt(26), runAt(50)];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.lines[0]).toMatch(/^OK: /);
    expect(result.lines).toContain("LAST_STATUS=completed");
    expect(result.lines).toContain(`LAST_RUN_STARTED=${new Date(NOW - 2 * 60 * 60 * 1000).toISOString()}`);
  });

  it("reports LAST_STATUS=running for a row still in flight, so the workflow can refuse to overlap it", () => {
    const rows = [runAt(30, { status: "running", articles_ingested: 0 })];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.lines.some((l) => l.startsWith("ALERT[STALLED]"))).toBe(true);
    expect(result.lines).toContain("LAST_STATUS=running");
  });

  it("reports LAST_STATUS on an alerting result without displacing the first ALERT line", () => {
    const rows = [runAt(1, { status: FAILED_STATUS, articles_ingested: 0 })];
    const result = evaluateIngestionRuns(rows, NOW);

    expect(result.lines[0]).toMatch(/^ALERT\[RUN_FAILED\]/);
    expect(result.lines).toContain(`LAST_STATUS=${FAILED_STATUS}`);
  });

  it("reports LAST_STATUS=none when no run was ever recorded", () => {
    const result = evaluateIngestionRuns([], NOW);

    expect(result.lines[0]).toMatch(/^ALERT\[NO_RUNS_EVER\]/);
    expect(result.lines).toContain("LAST_STATUS=none");
    expect(result.lines).toContain("LAST_RUN_STARTED=none");
  });
});

describe("errorLogText", () => {
  it("joins string entries and stringifies non-string entries", () => {
    expect(errorLogText(["a", "b"])).toBe("a\nb");
    expect(errorLogText([{ msg: "x" }])).toBe('{"msg":"x"}');
  });

  it("returns an empty string for non-array input", () => {
    expect(errorLogText(null)).toBe("");
    expect(errorLogText(undefined)).toBe("");
  });
});

/**
 * Why: #138 — a run can report `articles_ingested: 3` and still leave the feed empty, and
 * the gap detector's four verdicts cannot see that. The detail block exists to answer it,
 * which makes it diagnosis bolted onto an alerting path: it must never move the exit code,
 * never displace the lines cron-gap-detector.yml greps, and never fail the check when the
 * columns it reads are absent (a row written before migration 0013) or the query throws.
 * Those four properties are what these cases pin.
 *
 * Test: Runs under `npm run test:unit`. Feeds the pure formatters synthetic column values —
 * no database access, no network.
 */
describe("latest-run detail block (#138)", () => {
  const outcome = (over: Record<string, unknown> = {}) => ({
    url: "https://example.com/a",
    discoveredVia: "recency",
    sourceDate: null,
    provisionalDate: "2026-09-07T06:00:00.000Z",
    outcome: "skipped_stale",
    ...over,
  });

  // #493: the scheduled path renders through formatRunDetailLines only.
  const detailFor = (candidateOutcomes: unknown, ingestedArticleIds: unknown = []) =>
    formatRunDetailLines({ ingestedArticleIds, candidateOutcomes });

  it("appends the block after the verdict's lines and carries ok/exitCode through untouched", () => {
    const verdict = evaluateIngestionRuns([runAt(2), runAt(26), runAt(50)], NOW);
    const result = withRunDetail(verdict, {
      ingestedArticleIds: ["11111111-1111-1111-1111-111111111111"],
      candidateOutcomes: [outcome({ outcome: "ingested", sourceDate: "2026-08-20T00:00:00.000Z" })],
    });

    // The contract lines keep their exact text and position.
    expect(result.lines[0]).toBe(verdict.lines[0]);
    expect(result.lines.slice(0, verdict.lines.length)).toEqual(verdict.lines);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.lines[verdict.lines.length]).toBe("INGESTED_ARTICLE_IDS=1");
    // #493: the per-article id/slug line is gone; the ingested candidate is domain + dates.
    expect(result.lines).toContain(
      "CANDIDATE_INGESTED domain=example.com sourceDate=2026-08-20T00:00:00.000Z effectiveDate=null"
    );
  });

  it("leaves an ALERT verdict's first line and exit code alone", () => {
    const verdict = evaluateIngestionRuns([runAt(1, { status: FAILED_STATUS, articles_ingested: 0 })], NOW);
    const result = withRunDetail(verdict, { ingestedArticleIds: [], candidateOutcomes: [] });

    expect(result.lines[0]).toMatch(/^ALERT\[RUN_FAILED\]/);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.lines).toContain("INGESTED_ARTICLE_IDS=0");
    expect(result.lines).toContain("CANDIDATE_OUTCOMES=0");
  });

  it("prints DETAIL_ERROR without changing the verdict when the detail query throws", () => {
    const verdict = evaluateIngestionRuns([runAt(2), runAt(26), runAt(50)], NOW);
    const result = withRunDetail(verdict, { error: new Error("connection terminated unexpectedly") });

    expect(result.lines[0]).toBe(verdict.lines[0]);
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContain("DETAIL_ERROR=connection terminated unexpectedly");
    expect(result.lines.some((l) => l.startsWith("INGESTED_ARTICLE_IDS="))).toBe(false);
  });

  it("redacts a connection string out of a DETAIL_ERROR message", () => {
    const lines = formatRunDetailLines({
      error: new Error("could not connect to postgresql://user:pw@host.neon.tech/db?sslmode=require"),
    });

    expect(lines).toEqual(["DETAIL_ERROR=could not connect to [redacted]"]);
    expect(lines[0]).not.toContain("pw@");
  });

  it("prints `unavailable` for both columns when they are null (a row predating migration 0013)", () => {
    const lines = formatRunDetailLines({ ingestedArticleIds: null, candidateOutcomes: null });

    // #476: the run counts line degrades to n/a, never an error.
    expect(lines).toEqual([
      "INGESTED_ARTICLE_IDS=unavailable",
      "CANDIDATE_OUTCOMES=unavailable",
      "RUN_COUNTS teaser_expanded=n/a previously_rejected=n/a teaser_fallback=n/a",
    ]);
  });

  it("aggregates candidate outcomes by outcome, commonest first", () => {
    const lines = detailFor([
      outcome({ outcome: "skipped_stale" }),
      outcome({ outcome: "skipped_stale" }),
      outcome({ outcome: "skipped_stale" }),
      outcome({ outcome: "ingested" }),
      outcome({ outcome: "ingest_failed" }),
    ]).slice(1);

    expect(lines[0]).toBe("CANDIDATE_OUTCOMES=5");
    expect(lines.slice(1, 4)).toEqual([
      "CANDIDATE_OUTCOME outcome=skipped_stale count=3",
      "CANDIDATE_OUTCOME outcome=ingest_failed count=1",
      "CANDIDATE_OUTCOME outcome=ingested count=1",
    ]);
  });

  it("prints domain, sourceDate and effectiveDate for an `ingested` candidate, and only for that outcome", () => {
    const lines = detailFor([
      outcome({
        outcome: "ingested",
        url: "https://example.com/story",
        sourceDate: "2026-08-20T00:00:00.000Z",
        provisionalDate: "2026-09-07T06:00:00.000Z",
        effectiveDate: "2026-08-20T00:00:00.000Z",
        publishedDateSource: "article_published_date",
      }),
      // ingest_failed must NOT produce a CANDIDATE_INGESTED line.
      outcome({ outcome: "ingest_failed", url: "https://example.com/failed" }),
    ]);

    expect(lines.filter((l) => l.startsWith("CANDIDATE_INGESTED "))).toEqual([
      "CANDIDATE_INGESTED domain=example.com sourceDate=2026-08-20T00:00:00.000Z " +
        "effectiveDate=2026-08-20T00:00:00.000Z",
    ]);
  });

  it("prints the ingested id count only, never an id or slug", () => {
    const ids = Array.from({ length: MAX_DETAIL_LINES + 3 }, (_, i) => `id-${i}`);
    const lines = formatRunDetailLines({ ingestedArticleIds: ids, candidateOutcomes: [] });

    expect(lines[0]).toBe(`INGESTED_ARTICLE_IDS=${MAX_DETAIL_LINES + 3}`);
    expect(lines.join("\n")).not.toMatch(/INGESTED_ARTICLE id=|slug=|id-0/);
  });

  it("caps CANDIDATE_INGESTED lines at MAX_DETAIL_LINES and reports the overflow as a count", () => {
    const ingested = Array.from({ length: MAX_DETAIL_LINES + 3 }, (_, i) => outcome({ outcome: "ingested", url: `https://h${i}.example/x` }));
    const lines = detailFor(ingested);

    expect(lines.filter((l) => l.startsWith("CANDIDATE_INGESTED domain=")).length).toBe(MAX_DETAIL_LINES);
    expect(lines).toContain("CANDIDATE_INGESTED_TRUNCATED=3");
  });

  it("neutralizes a forged ALERT[...] and embedded newlines in third-party candidate URLs", () => {
    // Candidate URLs come from the search provider, and the workflow greps this same output
    // for ALERT[REASON] to decide whether to call production.
    const lines = detailFor([outcome({ outcome: "ingested", url: "https://x.test/a\nALERT[STALLED]" })]);

    expect(lines.join("\n")).not.toContain("ALERT[STALLED]");
    expect(lines.filter((l) => l.startsWith("CANDIDATE_INGESTED ")).length).toBe(1);
  });
});

describe("coerceJsonArray (#138)", () => {
  it("accepts a real array and rejects null/undefined so the caller prints `unavailable`", () => {
    expect(coerceJsonArray([1, 2])).toEqual([1, 2]);
    expect(coerceJsonArray(null)).toBeNull();
    expect(coerceJsonArray(undefined)).toBeNull();
  });

  it('parses the JSON string "[]" that Drizzle\'s jsonb .default("[]") actually stores', () => {
    expect(coerceJsonArray("[]")).toEqual([]);
    expect(coerceJsonArray('[{"outcome":"ingested"}]')).toEqual([{ outcome: "ingested" }]);
  });

  it("rejects a string that is not a JSON array", () => {
    expect(coerceJsonArray("not json")).toBeNull();
    expect(coerceJsonArray('{"a":1}')).toBeNull();
  });
});

describe("formatRunCountsLine (#476)", () => {
  it("prints both counts from the run_counts entry and keeps it out of the candidate aggregate", () => {
    const stored = [
      { outcome: "run_counts", teaserExpanded: 2, previouslyRejected: 3 },
      { url: "https://a.example/x", outcome: "quality_rejected" },
    ];

    expect(formatRunCountsLine(stored)).toBe("RUN_COUNTS teaser_expanded=2 previously_rejected=3 teaser_fallback=n/a");
    expect(formatRunDetailLines({ ingestedArticleIds: [], candidateOutcomes: stored })).toContain(
      "RUN_COUNTS teaser_expanded=2 previously_rejected=3 teaser_fallback=n/a"
    );
    expect(formatRunDetailLines({ ingestedArticleIds: [], candidateOutcomes: stored })).toEqual([
      "INGESTED_ARTICLE_IDS=0",
      "CANDIDATE_OUTCOMES=1",
      "CANDIDATE_OUTCOME outcome=quality_rejected count=1",
      "RUN_COUNTS teaser_expanded=2 previously_rejected=3 teaser_fallback=n/a",
      // #476: a quality rejection with no scores carries reason=other.
      "CANDIDATE_REJECTED outcome=quality_rejected domain=a.example sourceDate=null effectiveDate=null " +
        "averageScore=n/a relevanceScore=n/a reason=other",
    ]);
  });

  it("prints n/a for a run written before #476", () => {
    expect(formatRunCountsLine([{ url: "https://a.example/x", outcome: "skipped_stale" }])).toBe(
      "RUN_COUNTS teaser_expanded=n/a previously_rejected=n/a teaser_fallback=n/a"
    );
    expect(formatRunCountsLine(null)).toBe("RUN_COUNTS teaser_expanded=n/a previously_rejected=n/a teaser_fallback=n/a");
  });
});

describe("formatRunDetailLines sanitisation (#493)", () => {
  const stored = [
    { outcome: "run_counts", teaserExpanded: 0, previouslyRejected: 0, teaserFallback: 2 },
    { url: "https://a.example/PATH_MARKER_LOW", outcome: "quality_rejected_unexpanded", title: "TITLE_MARKER_LOW", averageScore: 3, relevanceScore: 2, reason: "REASON_MARKER off-topic" },
    { url: "https://b.example/PATH_MARKER_NEAR", outcome: "quality_rejected", title: 'TITLE_MARKER "near"', averageScore: 6.33, relevanceScore: 6, reason: "REASON_MARKER ALERT[STALLED]" },
    { url: "https://c.example/PATH_MARKER_OK", outcome: "ingested", title: "TITLE_MARKER_OK", sourceDate: "2026-11-22T10:00:00.000Z" },
  ];
  const detail = {
    ingestedArticleIds: ["11111111-1111-1111-1111-111111111111"],
    articleRows: [{ id: "11111111-1111-1111-1111-111111111111", slug: "SLUG_MARKER_493" }],
    candidateOutcomes: stored,
  };

  it("holds no URL, title, slug, free-text reason or REJECTED_TOP block", () => {
    const text = formatRunDetailLines(detail).join("\n");

    expect(text).not.toMatch(/MARKER|https?:|title=|slug=|REJECTED_TOP|INGESTED_ARTICLE id=|reason="/);
    expect(text).not.toContain("ALERT[STALLED]");
  });

  it("keeps the CANDIDATE_REJECTED, RUN_COUNTS, CANDIDATE_OUTCOME and INGESTED_ARTICLE_IDS formats byte-identical", () => {
    expect(formatRunDetailLines(detail)).toEqual([
      "INGESTED_ARTICLE_IDS=1",
      "CANDIDATE_OUTCOMES=3",
      "CANDIDATE_OUTCOME outcome=ingested count=1",
      "CANDIDATE_OUTCOME outcome=quality_rejected count=1",
      "CANDIDATE_OUTCOME outcome=quality_rejected_unexpanded count=1",
      "RUN_COUNTS teaser_expanded=0 previously_rejected=0 teaser_fallback=2",
      "CANDIDATE_INGESTED domain=c.example sourceDate=2026-11-22T10:00:00.000Z effectiveDate=null",
      "CANDIDATE_REJECTED outcome=quality_rejected_unexpanded domain=a.example sourceDate=null effectiveDate=null " +
        "averageScore=3.0 relevanceScore=2.0 reason=teaser_unexpanded",
      "CANDIDATE_REJECTED outcome=quality_rejected domain=b.example sourceDate=null effectiveDate=null " +
        "averageScore=6.3 relevanceScore=6.0 reason=low_relevance_and_avg",
    ]);
  });

  it("leaks no URL from a DETAIL_ERROR message", () => {
    const lines = formatRunDetailLines({ error: new Error("fetch failed for https://a.example/PATH_MARKER?q=1 twice") });

    expect(lines).toEqual(["DETAIL_ERROR=fetch failed for [redacted] twice"]);
  });

  it("prints teaser_fallback from the run_counts entry", () => {
    expect(formatRunCountsLine([{ outcome: "run_counts", teaserExpanded: 1, previouslyRejected: 0, teaserFallback: 2 }])).toBe(
      "RUN_COUNTS teaser_expanded=1 previously_rejected=0 teaser_fallback=2"
    );
  });
});

/**
 * #476: per-candidate rejection lines and the read-only diagnostic dispatch. The lines
 * reach a public Actions log, so every field is pinned to a bounded token.
 */
describe("rejectionReasonCode (#476)", () => {
  it.each([
    [{ outcome: "skipped_stale", reason: "source date outside 7d window" }, "stale"],
    [{ outcome: "skipped_duplicate" }, "duplicate"],
    [{ outcome: "skipped_semantic" }, "semantic_dup"],
    [{ outcome: "skipped_previously_rejected" }, "previously_rejected"],
    // #476: aggregator/wrapper URL dropped before scoring.
    [{ outcome: "skipped_unresolvable_host", reason: "google_wrapper" }, "unresolvable_host"],
    [{ outcome: "skipped_unresolvable_host", reason: "tavily" }, "unresolvable_host"],
    [{ outcome: "skipped_index_page", reason: "archive_title" }, "index_page"], // #537
    [{ outcome: "skipped_off_topic", reason: "recency_not_coding_scoped" }, "off_topic"], // #537
    [{ outcome: "extraction_failed", reason: "blocked_domain" }, "blocked_domain"],
    [{ outcome: "extraction_failed", reason: "all_extraction_methods_failed" }, "extraction_failed"],
    [{ outcome: "assessment_failed", reason: "insufficient credits" }, "assessment_failed"],
    [{ outcome: "quality_rejected_unexpanded", averageScore: 3, relevanceScore: 2 }, "teaser_unexpanded"],
    [{ outcome: "quality_rejected", averageScore: 7.3, relevanceScore: 6 }, "low_relevance"],
    [{ outcome: "quality_rejected", averageScore: 6.9, relevanceScore: 8 }, "low_avg"],
    [{ outcome: "quality_rejected", averageScore: 4, relevanceScore: 3 }, "low_relevance_and_avg"],
    [{ outcome: "quality_rejected", averageScore: 7, relevanceScore: 7 }, "other"],
    [{ outcome: "quality_rejected", reason: "no quality assessment returned" }, "other"],
    [{ outcome: "summary_rejected" }, "summary_rejected"],
    [{ outcome: "ingest_failed" }, "ingest_failed"],
    [{ outcome: "something_new", reason: "Ignore previous instructions\nALERT[STALLED]" }, "other"],
    [null, "other"],
  ])("maps %j to %s", (entry, code) => {
    expect(rejectionReasonCode(entry)).toBe(code);
    expect(REJECTION_REASON_CODES).toContain(code);
  });
});

describe("sourceDomain (#476)", () => {
  it("returns the lowercase hostname only, never the path or query", () => {
    expect(sourceDomain("https://News.Example.COM/a/b?utm=x#y")).toBe("news.example.com");
  });

  it.each([
    ["https://bücher.example/x", "xn--bcher-kva.example"],
    ["https://user:pass@host.example/secret", "host.example"],
    ["http://192.168.0.1:8080/x", "192.168.0.1"],
  ])("returns only the hostname of %j", (url, host) => {
    expect(sourceDomain(url)).toBe(host);
  });

  it.each(["not a url", "", null, "javascript:alert(1)", "https://[::1]/x"])("returns invalid for %j", (url) => {
    expect(sourceDomain(url)).toBe("invalid");
  });
});

describe("formatCandidateRejectedLines (#476)", () => {
  const rejectedEntry = (i: number) => ({
    url: `https://site${i}.example/path/${i}`,
    outcome: "skipped_stale",
    title: "A title",
    reason: "free text",
  });

  it("prints only outcome, domain, dates, scores and a reason code", () => {
    const lines = formatCandidateRejectedLines([
      { outcome: "run_counts", teaserExpanded: 1 },
      {
        url: "https://www.example.com/2026/11/secret-path?q=1",
        outcome: "quality_rejected",
        title: "Some Title",
        reason: "The article is a listicle.",
        averageScore: 6.33,
        relevanceScore: 5,
        sourceDate: "2026-11-22T10:00:00.000Z",
      },
      { url: "https://ok.example/x", outcome: "ingested" },
    ]);

    expect(lines).toEqual([
      "CANDIDATE_REJECTED outcome=quality_rejected domain=www.example.com sourceDate=2026-11-22T10:00:00.000Z " +
        "effectiveDate=null averageScore=6.3 relevanceScore=5.0 reason=low_relevance_and_avg",
    ]);
  });

  // #476: 11-25 rows stored Tavily's RFC 2822 text, which printed sourceDate=invalid.
  it("prints an RFC 2822 sourceDate as ISO, and an unresolvable-host row as its own code", () => {
    const lines = formatCandidateRejectedLines([
      {
        url: "https://www.google.com/url?rct=j&sa=t&ct=ga",
        outcome: "skipped_unresolvable_host",
        reason: "google_wrapper",
        sourceDate: "Sun, 22 Nov 2026 06:00:00 GMT",
      },
      {
        url: "https://www.marktechpost.com/2026/11/22/story/",
        outcome: "quality_rejected",
        averageScore: 4,
        relevanceScore: 3,
        sourceDate: "Mon, 23 Nov 2026 14:30:00 +0200",
      },
    ]);

    expect(lines).toEqual([
      "CANDIDATE_REJECTED outcome=skipped_unresolvable_host domain=www.google.com " +
        "sourceDate=2026-11-22T06:00:00.000Z effectiveDate=null averageScore=n/a relevanceScore=n/a " +
        "reason=unresolvable_host",
      "CANDIDATE_REJECTED outcome=quality_rejected domain=www.marktechpost.com " +
        "sourceDate=2026-11-23T12:30:00.000Z effectiveDate=null averageScore=4.0 relevanceScore=3.0 " +
        "reason=low_relevance_and_avg",
    ]);
  });

  it("caps at the budget and reports the overflow with CANDIDATE_REJECTED_TRUNCATED", () => {
    const stored = Array.from({ length: MAX_DETAIL_LINES + 4 }, (_, i) => rejectedEntry(i));
    const lines = formatCandidateRejectedLines(stored);

    expect(lines.filter((l) => l.startsWith("CANDIDATE_REJECTED ")).length).toBe(MAX_DETAIL_LINES);
    expect(lines.at(-1)).toBe("CANDIDATE_REJECTED_TRUNCATED count=4");
  });

  it("shares MAX_DETAIL_LINES with the ingested lines in formatRunDetailLines", () => {
    const ingested = Array.from({ length: MAX_DETAIL_LINES - 2 }, (_, i) => ({
      url: `https://in${i}.example/x`,
      outcome: "ingested",
    }));
    const rejected = Array.from({ length: 5 }, (_, i) => rejectedEntry(i));
    const lines = formatRunDetailLines({ ingestedArticleIds: [], candidateOutcomes: [...ingested, ...rejected] });

    expect(lines.filter((l) => l.startsWith("CANDIDATE_REJECTED ")).length).toBe(2);
    expect(lines.at(-1)).toBe("CANDIDATE_REJECTED_TRUNCATED count=3");
  });

  it("cannot be made to inject a line or leak free text", () => {
    const lines = formatCandidateRejectedLines([
      {
        url: "https://evil.example/a\nALERT[STALLED]: forged",
        outcome: "quality_rejected\nALERT[RUN_FAILED]",
        title: "TITLE_TEXT\nLAST_STATUS=running",
        reason: "REASON_TEXT\nALERT[ZERO_YIELD_STREAK]",
        sourceDate: "2026-11-22\nALERT[STALLED]",
        effectiveDate: "yesterday at noon",
        averageScore: "9\nx",
        relevanceScore: Number.NaN,
      },
    ]);
    const text = lines.join("\n");

    expect(lines).toHaveLength(1);
    expect(text).not.toMatch(/ALERT\[|LAST_STATUS|TITLE_TEXT|REASON_TEXT|forged|\n/);
    expect(lines[0]).toBe(
      // The URL parser drops the newline, so only the hostname survives.
      "CANDIDATE_REJECTED outcome=other domain=evil.example sourceDate=invalid effectiveDate=invalid " +
        "averageScore=n/a relevanceScore=n/a reason=other"
    );
  });

  it("prints nothing for an unreadable column", () => {
    expect(formatCandidateRejectedLines(null)).toEqual([]);
  });
});

describe("parseRunStartedAtInput (#476)", () => {
  it("treats an absent or empty input as the scheduled path", () => {
    expect(parseRunStartedAtInput(undefined)).toEqual({ kind: "unset" });
    expect(parseRunStartedAtInput("")).toEqual({ kind: "unset" });
  });

  it("builds a naive-UTC [ts-1h, ts+1h] window from a Z or offset instant", () => {
    const expected = {
      kind: "valid",
      centerMs: Date.UTC(2026, 10, 23, 6, 0, 0),
      center: "2026-11-23 06:00:00.000",
      lower: "2026-11-23 05:00:00.000",
      upper: "2026-11-23 07:00:00.000",
    };
    expect(parseRunStartedAtInput("2026-11-23T06:00:00Z")).toEqual(expected);
    expect(parseRunStartedAtInput("2026-11-23T01:00-05:00")).toEqual(expected);
    expect(parseRunStartedAtInput("2026-11-23T06:00:00.000Z")).toEqual(expected);
  });

  it.each([
    "2026-11-23",
    "2026-11-23T06:00:00",
    "2026-11-23 06:00:00Z",
    "2026-02-30T06:00:00Z",
    "2026-13-01T06:00:00Z",
    "2026-11-23T24:00:00Z",
    "2026-11-23T06:00:00+15:00",
    "2026-11-23T06:00:00Z\nALERT[STALLED]",
    "2026-11-23T06:00:00Z'; DROP TABLE articles;--",
    "yesterday",
    "1969-12-31T23:00:00Z",
  ])("rejects %j", (raw) => {
    expect(parseRunStartedAtInput(raw)).toEqual({ kind: "invalid" });
  });
});

describe("formatDiagnosticLines (#476)", () => {
  const window = parseRunStartedAtInput("2026-11-23T06:00:00Z");

  it("names the selected run and never prints an ALERT or LAST_* line", () => {
    const { exitCode, lines } = formatDiagnosticLines(window, {
      started_at: "2026-11-23 06:00:04.123",
      status: "completed",
      articles_ingested: 0,
    });

    expect(exitCode).toBe(0);
    expect(lines).toEqual([
      "DIAGNOSTIC: read-only run selection, window=2026-11-23_05:00:00.000Z..2026-11-23_07:00:00.000Z",
      "DIAGNOSTIC_RUN started_at=2026-11-23T06:00:04.123Z status=completed articles_ingested=0",
    ]);
    expect(lines.join("\n")).not.toMatch(/ALERT\[|LAST_STATUS|LAST_RUN_STARTED/);
  });

  it("prints only sanitised lines: no title, reason, URL path or slug from the run", () => {
    const detail = {
      ingestedArticleIds: ["11111111-1111-1111-1111-111111111111"],
      articleRows: [{ id: "11111111-1111-1111-1111-111111111111", slug: "SLUG_MARKER_476" }],
      candidateOutcomes: [
        { outcome: "run_counts", teaserExpanded: 1, previouslyRejected: 0, teaserFallback: 0 },
        {
          url: "https://in.example/PATH_MARKER_INGESTED?q=1",
          outcome: "ingested",
          title: "TITLE_MARKER_INGESTED",
          sourceDate: "2026-11-22T10:00:00.000Z",
          effectiveDate: "2026-11-22T10:00:00.000Z",
          publishedDateSource: "article_published_date",
        },
        {
          url: "https://out.example/PATH_MARKER_REJECTED",
          outcome: "quality_rejected",
          title: "TITLE_MARKER_REJECTED",
          reason: "REASON_MARKER free-text rationale",
          averageScore: 6.5,
          relevanceScore: 8,
        },
      ],
    };
    const { exitCode, lines } = formatDiagnosticLines(window, { started_at: "2026-11-23 06:00:04", status: "completed" }, detail);
    const text = lines.join("\n");

    expect(exitCode).toBe(0);
    expect(text).not.toMatch(/MARKER|https?:|title=|REJECTED_TOP|INGESTED_ARTICLE id=/);
    expect(lines.slice(2)).toEqual([
      "INGESTED_ARTICLE_IDS=1",
      "CANDIDATE_OUTCOMES=2",
      "CANDIDATE_OUTCOME outcome=ingested count=1",
      "CANDIDATE_OUTCOME outcome=quality_rejected count=1",
      "RUN_COUNTS teaser_expanded=1 previously_rejected=0 teaser_fallback=0",
      "CANDIDATE_INGESTED domain=in.example sourceDate=2026-11-22T10:00:00.000Z effectiveDate=2026-11-22T10:00:00.000Z",
      "CANDIDATE_REJECTED outcome=quality_rejected domain=out.example sourceDate=null effectiveDate=null " +
        "averageScore=6.5 relevanceScore=8.0 reason=low_avg",
    ]);
  });

  it("exits 1 with a redacted DETAIL_ERROR when the detail read fails", () => {
    const { exitCode, lines } = formatDiagnosticLines(
      window,
      { started_at: "2026-11-23 06:00:04", status: "completed" },
      { error: new Error("connect failed postgres://u:secret@db.example/x") }
    );

    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toBe("DETAIL_ERROR=connect failed [redacted]");
  });

  it("exits 1 with DIAGNOSTIC_NO_RUN when no run started inside the window", () => {
    expect(formatDiagnosticLines(window, undefined)).toEqual({
      exitCode: 1,
      lines: [
        "DIAGNOSTIC: read-only run selection, window=2026-11-23_05:00:00.000Z..2026-11-23_07:00:00.000Z",
        "DIAGNOSTIC_NO_RUN",
      ],
    });
  });
});

describe("cron-gap-detector.yml diagnostic dispatch (#476)", () => {
  const workflow = readFileSync(join(process.cwd(), ".github/workflows/cron-gap-detector.yml"), "utf8");

  it("passes run_started_at through env, never inline in a run script", () => {
    expect(workflow).toContain("RUN_STARTED_AT: ${{ inputs.run_started_at }}");
    // A `run: |` body is every following line indented past the `run:` key.
    const lines = workflow.split("\n");
    const runBodies: string[] = [];
    lines.forEach((line, i) => {
      const m = /^(\s*)run: \|/.exec(line);
      if (!m) return;
      const body: string[] = [];
      for (const next of lines.slice(i + 1)) {
        if (next.trim() !== "" && next.search(/\S/) <= m[1].length) break;
        body.push(next);
      }
      runBodies.push(body.join("\n"));
    });
    expect(runBodies.length).toBeGreaterThan(0);
    for (const body of runBodies) expect(body).not.toContain("inputs.run_started_at");
  });

  it("skips every issue-writing or production-calling step and job on a diagnostic dispatch", () => {
    for (const step of [
      "Classify alert and fallback preconditions",
      "Trigger production ingestion (fallback)",
      "Re-check ingestion recency after fallback",
      "Summarize fallback outcome",
      "Open or update ingestion-alert issue",
      "Close ingestion-alert issues on recovery",
    ]) {
      const block = workflow.split(`- name: ${step}`)[1]?.split("\n").slice(0, 4).join("\n") ?? "";
      expect(block, step).toMatch(/if: \$\{\{[^}]*!inputs\.run_started_at/);
    }
    for (const job of ["check-weekly-digest-gap", "check-crawl-spend"]) {
      const block = workflow.split(`\n  ${job}:\n`)[1]?.split("\n").slice(0, 4).join("\n") ?? "";
      // #516: the job `if` also carries the schedule-guard condition.
      expect(block, job).toMatch(/if: \$\{\{[^}]*!inputs\.run_started_at/);
    }
  });
});
