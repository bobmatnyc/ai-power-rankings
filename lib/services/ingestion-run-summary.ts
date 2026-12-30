/**
 * Why: #172 — the 2026-10-23 daily-news run answered 200 but logged no outcome, so
 * nobody could tell whether any article was assessed or added. The per-stage lines
 * the pipeline does emit are mostly `info`, and only `warn`/`error` lines reached
 * the production log for that run.
 * What: One structured "[AutomatedIngestion] Run summary" line per run, carrying
 * counts only (never URLs, titles, hosts or provider text) plus the run status and a
 * fixed-vocabulary failure cause. It also breaks `rejected` and `assessmentFailed`
 * down by fixed reason labels and buckets rejected scores against the thresholds.
 * Test: `tests/unit/ingestion-run-summary.test.ts`.
 */

import { loggers } from "@/lib/logger";
import { INGEST_THRESHOLDS, type QualityAssessment } from "@/lib/services/article-quality.service";
import type { DiscoveryPassStatsByPass } from "./discovery-pass-funnel"; // #516
import type { FeedReports } from "./feed-discovery"; // #516

export const RUN_SUMMARY_MSG = "[AutomatedIngestion] Run summary";

/**
 * #530: one article a run inserted. Production keeps only WARN lines, so this
 * rides on the Run summary. Id, slug, date, date source and host only: never the
 * title, body or full URL.
 */
export interface AddedArticleRecord {
  id: string;
  slug: string | null;
  publishedDate: string | null;
  dateSource: string | null;
  domain: string | null;
}

/** #530: bound on `addedArticles`; a run inserts a handful, so this never trims a real run. */
export const ADDED_ARTICLES_LIMIT = 50;

/** #530: host of a URL, or null when it does not parse. */
export function domainOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Stage counts the pipeline reaches. AutomatedIngestionService assigns each field
 * from the same value it already computes, at the moment it computes it, so a run
 * that stops early (fail-closed, timeout) still reports how far it got.
 */
export interface IngestionRunCounts {
  discovered: number;
  /** #575: search results whose URL was over SEARCH_URL_MAX_CHARS, dropped before any URL parsing. */
  droppedLongUrl: number;
  /** #537: index, archive or homepage results dropped before the freshness gate and any LLM call. */
  droppedIndexPage: number;
  /** #537: recency-pass results naming no tracked tool or AI-coding term, dropped before any LLM call. */
  droppedOffTopic: number;
  /** Stale at the freshness gate, plus (#536) candidates whose article date refuted the search date at insert. */
  stale: number;
  /** #536: candidates no article date confirmed (search-dated only, undated window, page unreadable); not inserted. */
  unverifiedSearchDate: number;
  /** Candidates left after the freshness filter. */
  candidates: number;
  urlDuplicates: number;
  /** #476: candidates skipped because a run within the lookback rejected their URL. */
  previouslyRejected: number;
  /** #516: the part of `previouslyRejected` the quality LLM rejected before. */
  previouslyRejectedQuality: number;
  /** #516: the part of `previouslyRejected` refused as `stale_article_date` before. */
  previouslyRejectedStale: number;
  /** #516: memory hits the raw URL would have missed; matched only by URL identity. */
  rememberedByIdentityOnly: number;
  /** #516: assessed candidates whose URL identity the memory held. Target 0; above 0 means a gap in the skip. */
  previouslyRejectedReassessed: number;
  /** #516: the memory read failed, so every candidate was assessed. */
  rejectedMemoryReadFailed: boolean;
  /** #516: stale before any LLM call: the search-date gate plus the page-date check. */
  staleBeforeAssessment: number;
  /** #516: stale only at insert, after the quality LLM and the analysis call. */
  staleAtInsert: number;
  /** #516: candidates whose host is a vendor domain (A2 numerator). */
  vendorDomain: number;
  /** #516: candidates whose title or URL names a tracked tool (not a generic coding term). */
  namesTrackedTool: number;
  /** #516: candidates the coding-scope rule evaluated (A2 denominator). */
  a2Denominator: number;
  /** #516: candidates the scope rule failed on and kept (fail open). */
  scopeFilterErrors: number;
  /** #516: pages whose date could not be read before assessment; handled as before. */
  pageDateUnreadable: number;
  semanticDuplicates: number;
  /** #366: the part of `semanticDuplicates` dropped as the same event (isSameEvent), not for title similarity. */
  sameEventDuplicates: number;
  /** Candidates with article content ready for assessment. */
  fetched: number;
  /** Candidates dropped before assessment, including blocked domains. */
  fetchFailed: number;
  blockedDomain: number;
  /** #538: teaser snippets replaced by extracted full text before assessment. */
  teaserExpanded: number;
  /** #538: teaser fetches that failed or returned no usable text; the snippet was scored. */
  teaserFallback: number;
  /** #560: teasers flagged for expansion but skipped by maxPerRun or the time budget. */
  teaserSkipped: number;
  /** Candidates that went through the quality LLM step. */
  assessed: number;
  assessmentFailed: number;
  rejected: number;
  passedQuality: number;
  /** Rows actually inserted into the articles table (always 0 on a dry run). */
  added: number;
  /** #530: id, slug, date and date source of each inserted article (first ADDED_ARTICLES_LIMIT). */
  addedArticles: AddedArticleRecord[];
  ingestFailed: number;
  /** #187: ingested articles none of whose tool mentions reached a catalogue tool (includes no mentions). */
  unmappedArticles: number;
  /** #187: the part of `unmappedArticles` whose catalogue read failed or came back empty. */
  toolCatalogueFailures: number;
  /** #172: why the `rejected` candidates were rejected; sums to `rejected`. */
  rejectReasons: Record<RejectReason, number>;
  /** #172: how far each rejected candidate's scores fell below the thresholds. */
  rejectScoreBuckets: { average: Record<ScoreBucket, number>; relevance: Record<ScoreBucket, number> };
  /** #172: why the `assessmentFailed` candidates got no verdict; sums to `assessmentFailed`. */
  assessmentFailedReasons: Record<AssessmentFailureReason, number>;
  /**
   * #516: per discovery pass, the provider count, the group ids and the stage
   * counts DiscoveryPassFunnel can attribute. Absent when no pass reported or
   * counting failed; never set by emptyRunCounts, so the other fields are unchanged.
   */
  passes?: DiscoveryPassStatsByPass;
  /** #516: per vendor feed, its status and where its items went (counts only); absent when no feed was read. */
  feeds?: FeedReports;
  /** #596: each search provider that failed, with its HTTP status (null: no answer); absent when none failed. */
  searchProviderFailures?: SearchProviderFailure[];
}

/** #596: a provider name and its HTTP status only, never provider text. */
export interface SearchProviderFailure {
  provider: "tavily" | "brave";
  status: number | null;
}

/**
 * Why a verdict-carrying candidate was rejected. `no_assessment`: no result came
 * back for the candidate. `other`: scores meet both thresholds yet the verdict is
 * not to ingest, so a drift between this classifier and the service shows up here.
 */
export const REJECT_REASONS = [
  "below_both_thresholds",
  "below_relevance_threshold",
  "below_average_threshold",
  "no_assessment",
  "other",
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

/** Distance below a threshold; `meets` means at or above it. */
export const SCORE_BUCKETS = ["meets", "within_0.5", "0.5_to_2", "over_2", "no_score"] as const;
export type ScoreBucket = (typeof SCORE_BUCKETS)[number];

/** Why an assessment produced no verdict (the candidate carries `error`). */
export const ASSESSMENT_FAILURE_REASONS = [
  "unparseable",
  "truncated",
  "circuit_breaker",
  "provider_error",
] as const;
export type AssessmentFailureReason = (typeof ASSESSMENT_FAILURE_REASONS)[number];

function zeroed<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
}

/** The fields of a QualityAssessment the breakdown reads: numbers, a flag, an error. */
export type AssessmentVerdict = Pick<
  QualityAssessment,
  "qualityScore" | "relevanceScore" | "credibilityScore" | "shouldIngest" | "error"
>;

function scoreBucket(score: number, threshold: number): ScoreBucket {
  if (!Number.isFinite(score)) return "no_score";
  const gap = threshold - score;
  if (gap <= 0) return "meets";
  if (gap <= 0.5) return "within_0.5";
  if (gap <= 2) return "0.5_to_2";
  return "over_2";
}

/** Reads the error text only to pick a label; the text itself never leaves here. */
function classifyAssessmentFailure(error: string): AssessmentFailureReason {
  if (error.startsWith("Quality assessment reply unparseable")) return "unparseable";
  if (/truncated at the token limit/i.test(error)) return "truncated";
  if (error.startsWith("circuit breaker open")) return "circuit_breaker";
  return "provider_error";
}

/**
 * Counts-only breakdown of the assessment step. `results[i]` is the assessment for
 * the i-th assessed candidate (undefined when none came back). A candidate is
 * rejected exactly when the service counts it so: `shouldIngest !== true` and no
 * `error`. A candidate with `error` is counted under `assessmentFailedReasons` only.
 */
export function classifyAssessments(results: ReadonlyArray<AssessmentVerdict | undefined>) {
  const rejectReasons = zeroed(REJECT_REASONS);
  const average = zeroed(SCORE_BUCKETS);
  const relevance = zeroed(SCORE_BUCKETS);
  const assessmentFailedReasons = zeroed(ASSESSMENT_FAILURE_REASONS);
  const { minimumAverageScore, minimumRelevanceScore } = INGEST_THRESHOLDS;

  for (const result of results) {
    if (result?.shouldIngest === true) continue;
    if (result?.error) {
      assessmentFailedReasons[classifyAssessmentFailure(result.error)]++;
      continue;
    }
    if (result === undefined) {
      rejectReasons.no_assessment++;
      average.no_score++;
      relevance.no_score++;
      continue;
    }
    // Same formula as ArticleQualityService.parseAssessmentResponse.
    const avg = (result.qualityScore + result.relevanceScore + result.credibilityScore) / 3;
    const averageBucket = scoreBucket(avg, minimumAverageScore);
    const relevanceBucket = scoreBucket(result.relevanceScore, minimumRelevanceScore);
    average[averageBucket]++;
    relevance[relevanceBucket]++;
    const lowAverage = averageBucket !== "meets";
    const lowRelevance = relevanceBucket !== "meets";
    if (averageBucket === "no_score" || relevanceBucket === "no_score") rejectReasons.no_assessment++;
    else if (lowAverage && lowRelevance) rejectReasons.below_both_thresholds++;
    else if (lowRelevance) rejectReasons.below_relevance_threshold++;
    else if (lowAverage) rejectReasons.below_average_threshold++;
    else rejectReasons.other++;
  }

  return { rejectReasons, rejectScoreBuckets: { average, relevance }, assessmentFailedReasons };
}

/** #516: the run-level intake counts persisted with the run row (the per-pass ones ride on `passes`). */
export const INTAKE_COUNT_KEYS = [
  "previouslyRejectedQuality",
  "previouslyRejectedStale",
  "rememberedByIdentityOnly",
  "previouslyRejectedReassessed",
  "rejectedMemoryReadFailed",
  "staleBeforeAssessment",
  "staleAtInsert",
  "vendorDomain",
  "namesTrackedTool",
  "a2Denominator",
  "scopeFilterErrors",
  "pageDateUnreadable",
] as const;
export type IntakeCounts = Pick<IngestionRunCounts, (typeof INTAKE_COUNT_KEYS)[number]>;

export function pickIntakeCounts(counts: IngestionRunCounts): IntakeCounts {
  return Object.fromEntries(INTAKE_COUNT_KEYS.map((key) => [key, counts[key]])) as IntakeCounts;
}

export function emptyRunCounts(): IngestionRunCounts {
  return {
    discovered: 0,
    droppedLongUrl: 0, // #575
    droppedIndexPage: 0, // #537
    droppedOffTopic: 0, // #537
    stale: 0,
    unverifiedSearchDate: 0, // #536
    candidates: 0,
    urlDuplicates: 0,
    previouslyRejected: 0, // #476
    previouslyRejectedQuality: 0, // #516
    previouslyRejectedStale: 0,
    rememberedByIdentityOnly: 0,
    previouslyRejectedReassessed: 0,
    rejectedMemoryReadFailed: false,
    staleBeforeAssessment: 0,
    staleAtInsert: 0,
    vendorDomain: 0,
    namesTrackedTool: 0,
    a2Denominator: 0,
    scopeFilterErrors: 0,
    pageDateUnreadable: 0,
    semanticDuplicates: 0,
    sameEventDuplicates: 0,
    fetched: 0,
    fetchFailed: 0,
    blockedDomain: 0,
    teaserExpanded: 0, // #538
    teaserFallback: 0, // #538
    teaserSkipped: 0, // #560
    assessed: 0,
    assessmentFailed: 0,
    rejected: 0,
    passedQuality: 0,
    added: 0,
    addedArticles: [], // #530
    ingestFailed: 0,
    unmappedArticles: 0, // #187
    toolCatalogueFailures: 0, // #187
    ...classifyAssessments([]),
  };
}

/** #530: records one inserted article on the run counts, bounded by ADDED_ARTICLES_LIMIT. */
export function noteAddedArticle(
  counts: Pick<IngestionRunCounts, "addedArticles">,
  article: AddedArticleRecord
): void {
  if (counts.addedArticles.length < ADDED_ARTICLES_LIMIT) counts.addedArticles.push(article);
}

/**
 * #187: counts one ingested article's tool mapping into the run counts.
 * Fail closed: a missing report counts as unmapped, never as mapped.
 */
export function noteToolMapping(
  counts: Pick<IngestionRunCounts, "unmappedArticles" | "toolCatalogueFailures">,
  report: { articleUnmapped: boolean; catalogueError: string | null } | undefined
): void {
  if (report && !report.articleUnmapped) return;
  counts.unmappedArticles++;
  if (report?.catalogueError) counts.toolCatalogueFailures++;
}

/** #367: leads the run's content-fetch failure line (summarizeFailedFetches). */
export const FETCH_FAILURE_PREFIX = "Content fetch failed for";

/** #596: leads the run error when every configured search provider failed. */
export const ALL_SEARCH_FAILED_PREFIX = "All search providers failed";
/** #596: leads the run error when one search provider failed and another answered. */
export const SEARCH_FALLBACK_PREFIX = "Search provider failed, another answered";

export type RunFailureCause =
  | "provider_billing"
  | "provider_auth"
  | "fetch_failed"
  | "all_search_failed" // #596
  | "search_provider_failed" // #596: the run went on with another provider
  | "assessment_truncated"
  | "assessment_unparseable"
  | "assessment_failed"
  | "pipeline_timeout"
  | "pipeline_error"
  | "no_search_provider"
  | "no_content_fetched"
  | "ingest_failed"
  | "persistence_failed"
  | "other";

/**
 * Maps the run's first error to a fixed label, so the summary names the cause
 * without copying provider text (which can carry URLs) into the log.
 */
export function classifyRunFailure(errors: readonly string[]): RunFailureCause | null {
  const first = errors[0];
  if (first === undefined) return null;
  if (first.startsWith("Provider billing error")) return "provider_billing";
  if (first.startsWith("Provider auth error")) return "provider_auth"; // #367
  if (first.startsWith(FETCH_FAILURE_PREFIX)) return "fetch_failed"; // #367
  if (first.startsWith("Quality assessment failed for all")) {
    if (/truncated/i.test(first)) return "assessment_truncated";
    if (/unparseable|no numeric score/i.test(first)) return "assessment_unparseable";
    return "assessment_failed";
  }
  if (first.startsWith("Pipeline timeout")) return "pipeline_timeout";
  if (first.startsWith(`Pipeline error: ${ALL_SEARCH_FAILED_PREFIX}`)) return "all_search_failed"; // #596
  if (first.startsWith(SEARCH_FALLBACK_PREFIX)) return "search_provider_failed"; // #596
  if (first.startsWith("Pipeline error")) return "pipeline_error";
  if (first.startsWith("No search API configured")) return "no_search_provider";
  if (first.startsWith("Could not fetch content")) return "no_content_fetched";
  if (first.startsWith("Failed to ingest")) return "ingest_failed";
  if (first.startsWith("Run row persistence failed")) return "persistence_failed";
  return "other";
}

export interface RunSummaryInput {
  runId: string;
  status: "completed" | "failed" | "partial";
  errors: readonly string[];
  durationMs: number;
  dryRun: boolean;
}

/** The exact object the summary line carries. */
export function buildRunSummary(run: RunSummaryInput, counts: IngestionRunCounts) {
  return {
    runId: run.runId,
    status: run.status,
    cause: classifyRunFailure(run.errors),
    dryRun: run.dryRun,
    ...counts, // #530: includes `addedArticles`; `added` stays the plain count
    duplicates: counts.urlDuplicates + counts.semanticDuplicates,
    rejectThresholds: { ...INGEST_THRESHOLDS }, // #172: what the score buckets measure against
    errorCount: run.errors.length,
    durationMs: run.durationMs,
  };
}

/**
 * Emits the summary line. A failed run logs at `error`; any other at `warn`, the
 * lowest level that reached the production log for the #172 run. Never throws: a
 * logging fault must not change the run result or the route's status code.
 */
export function logRunSummary(run: RunSummaryInput, counts: IngestionRunCounts): void {
  try {
    const summary = buildRunSummary(run, counts);
    if (run.status === "failed") {
      loggers.api.error(RUN_SUMMARY_MSG, summary);
    } else {
      loggers.api.warn(RUN_SUMMARY_MSG, summary);
    }
  } catch {
    // Deliberately empty: see the doc comment.
  }
}
