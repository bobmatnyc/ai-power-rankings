/**
 * Rejected-candidate log line (#516).
 *
 * Why: the Run summary carries counts only. To judge the scope filter and the quality gate
 * (A2, A3) someone had to read candidate_outcomes from the database; the 2026-12-19 run
 * could not say which of 18 assessed candidates scored what.
 * What: One WARN line per run, "[AutomatedIngestion] Rejected candidates", with at most
 * REJECTED_LOG_MAX_ENTRIES entries `{title, host, pass, outcome, reason, relevance?, average?}`
 * for candidates rejected by the quality gate, the coding-scope rule or a stale date. The
 * title is cut to REJECTED_LOG_TITLE_MAX characters; the host is the URL's host, never the
 * URL; the reason is a fixed code (quality rejections get a threshold code derived from the
 * scores, never the assessor's rationale). No page text.
 * Line limit: the production log keeps one line up to about 4 KB (assumed from Vercel's
 * runtime-log limit; not verified in this repo). The entries array is kept within
 * REJECTED_LOG_MAX_BYTES (3800) of JSON: entries are dropped from the tail until it fits, and the line
 * says how many were left out (`omitted`). Every candidate stays in candidate_outcomes (up to
 * CANDIDATE_OUTCOME_LIMIT), so nothing omitted here is lost.
 * Test: `tests/unit/rejected-candidate-log-516.test.ts`.
 */

import { INGEST_THRESHOLDS } from "./article-quality.service";
import { loggers } from "@/lib/logger";
import { cutWithoutLoneSurrogate } from "./surrogate-safe-cut";

export const REJECTED_CANDIDATES_MSG = "[AutomatedIngestion] Rejected candidates";
export const REJECTED_LOG_MAX_ENTRIES = 40;
export const REJECTED_LOG_TITLE_MAX = 120;
export const REJECTED_LOG_REASON_MAX = 60;
/** JSON bytes allowed for the entries array; the rest of the 4 KB line is the logger envelope and counts. */
export const REJECTED_LOG_MAX_BYTES = 3800;

const REJECTED_OUTCOMES: ReadonlySet<string> = new Set([
  "quality_rejected",
  "quality_rejected_unexpanded",
  "skipped_off_topic",
  "skipped_stale",
  "skipped_unverified_date",
]);

/** The outcome fields this log reads. */
export interface RejectedOutcomeInput {
  url: string;
  outcome: string;
  reason?: string;
  title?: string;
  discoveredVia?: string;
  discoveryPass?: string;
  averageScore?: number;
  relevanceScore?: number;
}

export interface RejectedLogEntry {
  title: string;
  host: string;
  pass: string;
  outcome: string;
  reason: string;
  relevance?: number;
  average?: number;
}

/** Short outcome labels, so a 20-candidate run fits the line. */
const OUTCOME_LABEL: Readonly<Record<string, string>> = {
  quality_rejected: "quality",
  quality_rejected_unexpanded: "quality_unexpanded",
  skipped_off_topic: "off_topic",
  skipped_stale: "stale",
  skipped_unverified_date: "unverified_date",
};

const round1 = (n: number): number => Math.round(n * 10) / 10;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "unknown";
  }
}

/** Threshold code for a quality rejection, from the scores alone. */
function qualityCode(relevance: number | undefined, average: number | undefined): string {
  if (relevance === undefined || average === undefined) return "no_score";
  const lowRelevance = relevance < INGEST_THRESHOLDS.minimumRelevanceScore;
  const lowAverage = average < INGEST_THRESHOLDS.minimumAverageScore;
  if (lowRelevance && lowAverage) return "both_low";
  if (lowRelevance) return "relevance_low";
  if (lowAverage) return "average_low";
  return "other";
}

export function toRejectedLogEntry(outcome: RejectedOutcomeInput): RejectedLogEntry {
  const quality = outcome.outcome === "quality_rejected" || outcome.outcome === "quality_rejected_unexpanded";
  const hasScores = typeof outcome.relevanceScore === "number" && typeof outcome.averageScore === "number";
  return {
    title: cutWithoutLoneSurrogate(outcome.title ?? "", REJECTED_LOG_TITLE_MAX),
    host: hostOf(outcome.url),
    pass: outcome.discoveryPass ?? outcome.discoveredVia ?? "unknown",
    outcome: OUTCOME_LABEL[outcome.outcome] ?? outcome.outcome,
    reason: quality
      ? qualityCode(outcome.relevanceScore, outcome.averageScore)
      : cutWithoutLoneSurrogate(outcome.reason ?? "", REJECTED_LOG_REASON_MAX),
    ...(quality && hasScores
      ? { relevance: round1(outcome.relevanceScore as number), average: round1(outcome.averageScore as number) }
      : {}),
  };
}

/** The entries to log, in outcome order, bounded by entry count and by JSON bytes; `omitted` counts the rest. */
export function buildRejectedCandidateLog(outcomes: readonly RejectedOutcomeInput[]): {
  entries: RejectedLogEntry[];
  omitted: number;
  total: number;
} {
  const all = outcomes.filter((o) => REJECTED_OUTCOMES.has(o.outcome)).map(toRejectedLogEntry);
  const entries = all.slice(0, REJECTED_LOG_MAX_ENTRIES);
  while (entries.length > 0 && Buffer.byteLength(JSON.stringify(entries), "utf8") > REJECTED_LOG_MAX_BYTES) {
    entries.pop();
  }
  return { entries, omitted: all.length - entries.length, total: all.length };
}

/** Emits the line; never throws, and logs nothing when no candidate was rejected. */
export function logRejectedCandidates(outcomes: readonly RejectedOutcomeInput[]): void {
  try {
    const { entries, omitted, total } = buildRejectedCandidateLog(outcomes);
    if (total === 0) return;
    loggers.api.warn(REJECTED_CANDIDATES_MSG, { total, shown: entries.length, omitted, rejectedCandidates: entries });
  } catch {
    // Deliberately empty: a logging fault must not change the run result.
  }
}
