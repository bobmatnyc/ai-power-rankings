/**
 * Automated Ingestion Orchestrator Service
 * Coordinates the daily news ingestion pipeline:
 * 1. Creates ingestion run record
 * 2. Discovers articles via BraveSearchService
 * 3. Drops window-pass articles whose source published date is stale (see
 *    FRESHNESS_WINDOW_DAYS and passesFreshnessGate)
 * 4. Filters duplicates via existing articles
 * 5. Assesses quality via ArticleQualityService
 * 6. Ingests passing articles via ArticleIngestionService
 * 7. Updates run record with metrics
 */

import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import { articleDatedSince, newestArticleFirst } from "@/lib/db/article-effective-date"; // #590
import { getDb } from "@/lib/db/connection";
import { SummaryRejectedError } from "@/lib/article-summary"; // #180
import { ArticleBodyRejectedError, assertArticleBody } from "./article-body-guard"; // #477, #476
import {
  automatedIngestionRuns,
  articles,
  type AutomatedIngestionRun,
  type IngestionRunType,
} from "@/lib/db/schema";
import { ArticleIngestionService } from "./article-ingestion.service";
import { BraveSearchService, type BraveSearchResult } from "./brave-search.service";
import { NEWS_INCLUDE_DOMAINS } from "./discovery-domains"; // #476
import {
  countedPass,
  formatDiscoveryPassLine,
  type DiscoveryPassCounts,
  type DiscoveryPassListener,
  type DiscoveryPassName, // #537: recorded on each candidate outcome
} from "./discovery-pass-counts"; // #476: per-pass counts, logged and persisted
// #516: per-pass stage counts for the Run summary and run_counts; fails open.
import { DiscoveryPassFunnel, type DiscoveryPassStatsByPass } from "./discovery-pass-funnel";
import { loadTrackedToolNames } from "./discovery-queries"; // #537: tool names for the coding-scope rule
import { prefilterCandidates } from "./candidate-prefilter"; // #537
// #476: the insert path's own URL identity and typed duplicate error.
import {
  canonicalizeUrl,
  DuplicateSourceUrlError,
} from "@/lib/db/repositories/articles/source-url";
import {
  TavilySearchService,
  type DiscoveredVia,
  type TavilySearchResult,
} from "./tavily-search.service";
import { PublishedDateRejectedError, RESOLVER_WINDOW_DAYS, type PublishedDateSource } from "./published-date-resolver";
import {
  ArticleQualityService,
  type QualityAssessment,
  type ArticleToAssess,
} from "./article-quality.service";
import { jinaReaderService } from "./jina-reader.service";
import { tavilyExtractService } from "./tavily-extract.service";
import { isDomainBlocked, addBlockedDomain } from "./blocked-domains.config";
import { ProviderBillingFailures } from "./provider-billing-errors";
// #552; #554: toWellFormedDeep is the one well-formed pass before the run-row write.
import { cutWithoutLoneSurrogate, toWellFormedDeep } from "./surrogate-safe-cut";
import { isProviderApiError, providerApiStatusOf } from "./provider-api-error"; // #367
import { safeProviderErrorText } from "./provider-error-text"; // #596
import { runWithUsageRun } from "./provider-usage"; // #325
import {
  isNewsVerb,
  isSameEvent,
  sharedEventTermCount,
  subjectsConflict,
  type DatedTitle,
} from "./same-event-dedup"; // #366
// #172: one counts-only summary line per run.
import {
  classifyAssessments,
  emptyRunCounts,
  FETCH_FAILURE_PREFIX, // #367
  ALL_SEARCH_FAILED_PREFIX, // #596
  logRunSummary,
  SEARCH_FALLBACK_PREFIX, // #596
  noteToolMapping, // #187
  noteAddedArticle, // #530
  domainOf, // #530
  pickIntakeCounts, // #516
  type IngestionRunCounts,
  type IntakeCounts,
} from "./ingestion-run-summary";
import type { ToolMappingReport } from "./tool-mention-catalogue"; // #187
import { loggers } from "@/lib/logger";
// #516: one URL identity for the in-run dedup, the duplicate-article check and the rejected-URL memory.
import { dedupeByIdentity, stripUserinfo, UrlIdentityIndex } from "./url-identity";
import { gateStalePages } from "./page-date-gate"; // #516
import { fetchDiscoveryFeeds, selectFeedCandidates, type FeedFetch, type FeedReports } from "./feed-discovery"; // #516
import { logRejectedCandidates } from "./rejected-candidate-log"; // #516

// Unified search result type
type SearchResult = BraveSearchResult | TavilySearchResult;

// Identifies which search provider produced a given result set.
type SearchProvider = "tavily" | "brave";
/** #596: told each failed search provider once; `status` is null when it gave no HTTP answer. */
type ProviderFailureListener = (provider: SearchProvider, message: string, status: number | null) => void;

// Re-export types for consumers
export type { IngestionRunType } from "@/lib/db/schema";

// ---------------------------------------------------------------------------
// Freshness gate — see isFreshPublishedDate() below.
// ---------------------------------------------------------------------------

/**
 * Maximum age (in days) of a discovered article's OWN source published date for
 * that article to count as fresh yield.
 *
 * Why: Discovery carries each result's publisher-supplied date straight through
 * to the insert, which accepted any parseable date. From ~2026-08-20 every discovered article carried a
 * date weeks to months old, so runs inserted rows and reported healthy positive
 * `articlesIngested` counts while nothing surfaced in any publishedDate-ordered
 * or publishedDate-filtered view (recent news, sitemap top, or the monthly
 * editorial's month-window aggregation). That is the fail-open branch this
 * constant closes.
 *
 * 14 days is wide enough to keep a genuinely recent story that a provider
 * indexed late (daily-cron cadence plus provider indexing lag routinely surfaces
 * items several days old), and narrow enough that a months-old article can never
 * pass as current news. It doubles as the default provider lookback window so
 * discovery stops requesting candidates the gate would only reject.
 *
 * #575: one value for the search-date gate, the page-date probe and the insert-time resolver;
 * every "outside Nd window" reason they log names it. It is RESOLVER_WINDOW_DAYS (14).
 *
 * Test: `isFreshPublishedDate` cases in automated-ingestion.freshness.test.ts;
 * `tests/unit/staleness-window-575.test.ts`.
 */
export const FRESHNESS_WINDOW_DAYS = RESOLVER_WINDOW_DAYS; // #575: one window, not two literals

/**
 * #575: longest search-result URL the pipeline reads. Node 24+ parses a long query of
 * parameters without `=` in time growing with the square of its length (2 MB: about 85 s),
 * and each URL is parsed several times per run. Same limit as a feed link (FEED_LIMITS.linkChars).
 */
export const SEARCH_URL_MAX_CHARS = 2048;

/**
 * Minimum word-level Jaccard overlap (normalized titles) for two titles to count
 * as the same story in the semantic duplicate filter.
 *
 * Why: the "key entity" bonus let one shared word (claude, copilot, github, ...)
 * push unrelated titles over the 0.35 threshold; on 2026-10-27 that dropped 13 of
 * 18 distinct candidates. Derivation: the highest word overlap between distinct
 * 10-27 stories is 0.44; the lowest among true duplicates (rephrased headline) is
 * 0.57, and the 10-23 Flint match scored 0.92 combined, which needs word overlap
 * of at least 0.8 (0.4 * j + 0.6 * entity <= 0.92 with entity <= 1).
 *
 * Test: automated-ingestion.semantic-dedup.test.ts.
 */
export const SEMANTIC_DUPLICATE_MIN_WORD_OVERLAP = 0.5;

/**
 * Word overlap at or above which the #319 title score skips the shared
 * event-term check: the titles are near-identical (re-posts, case changes).
 *
 * Why (#366 review): below it, a subject plus "code" or one noun reached the
 * 0.5 floor ("Claude Code gets plugin marketplace" / "... remote sessions
 * marketplace"), so a match also needs two shared event terms.
 * Test: automated-ingestion.same-event-dedup.test.ts.
 */
export const SEMANTIC_DUPLICATE_NEAR_IDENTICAL_OVERLAP = 0.8;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// #366: the reason duplicateReason() returns for an isSameEvent drop; counted in the run summary.
const SAME_EVENT_REASON = "same event";

/**
 * Why: A stale source date must not reach the insert path as healthy yield —
 * see FRESHNESS_WINDOW_DAYS.
 * What: Returns true when `publishedDate` is within FRESHNESS_WINDOW_DAYS before
 * `nowMs`. Missing, empty, and unparseable dates return true: they are not
 * evidence of staleness, and `resolveEffectivePublishedDate` judges the candidate at insert. Future-dated articles also return true: publisher clock skew and
 * timezone rounding are not staleness, and rejecting them would drop real news.
 * Pure (clock injected), so it is unit-testable without a database or network.
 *
 * @param publishedDate - Source-supplied published date, as discovery returns it
 * @param nowMs - Injectable clock, for deterministic tests
 * @param windowDays - Freshness window; defaults to FRESHNESS_WINDOW_DAYS. A run
 *   that widens its provider lookback (`DailyDiscoveryOptions.days`) widens this
 *   in step, so an operator-requested 30-day backfill is not silently gated back
 *   down to 14.
 * Test: `isFreshPublishedDate` cases in automated-ingestion.freshness.test.ts.
 */
export function isFreshPublishedDate(
  publishedDate: string | null | undefined,
  nowMs: number = Date.now(),
  windowDays: number = FRESHNESS_WINDOW_DAYS
): boolean {
  if (!publishedDate) return true;

  const parsed = new Date(publishedDate);
  if (Number.isNaN(parsed.getTime())) return true;

  const ageMs = nowMs - parsed.getTime();
  if (ageMs < 0) return true;

  return ageMs <= windowDays * MS_PER_DAY;
}

/** The two fields the gate-time freshness decisions read off a candidate. */
export interface FreshnessCandidate {
  publishedDate: string | null | undefined;
  discoveredVia?: DiscoveredVia;
}

/** A candidate with no tag came from the broader window pass (or from Brave). */
export function discoveredViaOf(item: FreshnessCandidate): DiscoveredVia {
  return item.discoveredVia ?? "window";
}

/**
 * Why: #132 — before extraction runs there is no LLM-extracted date yet, so
 * the only signals available are the provider's `publishedDate` and which pass
 * found the candidate. Tavily's date is frequently weeks stale for a page its
 * own `time_range: 'day'` pass just returned, so keying the gate and the sort
 * on that date alone dropped or de-prioritized exactly the same-day articles
 * the recency pass exists to surface.
 * What: Returns the epoch-ms date to gate and sort on. The provider's date
 * wins when it parses and falls inside the freshness window. Otherwise a
 * recency-pass candidate falls back to `nowMs` — the run's discovery time —
 * because Tavily has asserted the page is last-24h content independently of
 * the date string it reports. Anything else keeps the parsed date (NaN when
 * missing or unparseable), so a window candidate behaves exactly as pre-#132.
 * Test: `provisionalPublishedDateMs` cases in
 * automated-ingestion.recency-freshness.test.ts.
 */
export function provisionalPublishedDateMs(
  item: FreshnessCandidate,
  nowMs: number = Date.now(),
  windowDays: number = FRESHNESS_WINDOW_DAYS
): number {
  const parsed = item.publishedDate ? new Date(item.publishedDate).getTime() : Number.NaN;
  if (!Number.isNaN(parsed) && isFreshPublishedDate(item.publishedDate, nowMs, windowDays)) {
    return parsed;
  }
  if (discoveredViaOf(item) === "recency") return nowMs;
  return parsed;
}

/**
 * Why: #132 — a stale provider date must not drop a candidate the recency pass
 * found, or the pass adds nothing: the run of 2026-09-03 discovered same-day
 * pages whose Tavily dates read Aug 20, Aug 21 and Aug 30.
 * What: Returns true for every recency-pass candidate. A window-pass candidate
 * keeps the pre-#132 decision — isFreshPublishedDate against the provider date.
 * Test: `passesFreshnessGate` cases in
 * automated-ingestion.recency-freshness.test.ts.
 */
export function passesFreshnessGate(
  item: FreshnessCandidate,
  nowMs: number = Date.now(),
  windowDays: number = FRESHNESS_WINDOW_DAYS
): boolean {
  if (discoveredViaOf(item) === "recency") return true;
  return isFreshPublishedDate(item.publishedDate, nowMs, windowDays);
}

/**
 * Why: #125 — discovery is provider-relevance-ordered, not date-ordered.
 * Two caps downstream truncate that relevance order: the content-prep slice
 * (`newArticles.slice(0, maxArticles * 2)`) and the final ingest slice
 * (`passingArticles.slice(0, maxArticles)`). A same-day article ranked #18 by
 * provider relevance was silently dropped by the first cap even though an
 * 8-day-old article ranked #5 survived — the diagnostic behind #125 found
 * freshest-ingested items were consistently 1-3 days old, never same-day,
 * across 6 days of runs. Reordering candidates freshest-first before either
 * cap closes that gap without touching the caps themselves.
 * What: Returns a NEW array (input not mutated) sorted descending by the
 * PROVISIONAL published date — the provider date when it is inside the
 * freshness window, else `nowMs` for a recency-pass candidate, else the parsed
 * provider date (see provisionalPublishedDateMs). #132 changed the sort key
 * from the raw `publishedDate` to that provisional date, so a recency-pass
 * candidate carrying a weeks-old Tavily date is no longer ordered behind a
 * window candidate that merely reports a newer one. Entries whose provisional
 * date is missing or unparseable sort after every entry with a valid one —
 * their true age is unknown, and treating an unknown as "freshest" would
 * starve a genuinely fresh dated article of cap space for no evidence-based
 * reason. isFreshPublishedDate's fail-open ("missing/unparseable is fresh")
 * stays unaffected: the gate runs before this on the same list and already
 * decided these entries pass.
 * Test: `sortByFreshness` cases in automated-ingestion.freshness.test.ts and
 * automated-ingestion.recency-freshness.test.ts.
 */
export function sortByFreshness<T extends FreshnessCandidate>(
  items: T[],
  nowMs: number = Date.now(),
  windowDays: number = FRESHNESS_WINDOW_DAYS
): T[] {
  return [...items].sort((a, b) => {
    const aTime = provisionalPublishedDateMs(a, nowMs, windowDays);
    const bTime = provisionalPublishedDateMs(b, nowMs, windowDays);
    const aValid = !Number.isNaN(aTime);
    const bValid = !Number.isNaN(bTime);
    if (aValid && bValid) return bTime - aTime;
    if (aValid) return -1;
    if (bValid) return 1;
    return 0;
  });
}

/**
 * What happened to one discovered candidate. Every terminal disposition the
 * pipeline can reach is representable, so the list explains a zero-yield run.
 */
export type CandidateOutcomeKind =
  | "skipped_stale"
  | "skipped_duplicate"
  | "skipped_semantic"
  | "extraction_failed"
  // #167: the quality LLM call itself failed (e.g. out of credits) — not a rejection.
  | "assessment_failed"
  | "quality_rejected"
  // #476: rejected after its full-text fetch failed, so scored on the snippet.
  // Not read by the rejected-URL lookback: a transient extractor error must
  // not hide the article for REJECTED_URL_LOOKBACK_DAYS.
  | "quality_rejected_unexpanded"
  // #476: quality_rejected in a run within REJECTED_URL_LOOKBACK_DAYS; not re-assessed.
  | "skipped_previously_rejected"
  // #476: an aggregator/wrapper URL (google.*, news.google.*, tavily.com) or a
  // malformed URL, dropped before any paid work; `reason` names the host rule.
  | "skipped_unresolvable_host"
  // #537: an index, archive or homepage result, dropped before any LLM call; `reason` names the rule.
  | "skipped_index_page"
  // #537: a recency-pass result naming no tracked tool or AI-coding term, dropped before any LLM call.
  | "skipped_off_topic"
  // #180: the generated summary failed validation twice; `reason` names the failed checks.
  | "summary_rejected"
  // #536: no article date confirmed it (search-dated only, undated window, page unreadable); not inserted.
  | "skipped_unverified_date"
  | "ingest_failed"
  | "ingested";

/**
 * Why: #132 — the run row recorded counts only, so "a fresh candidate existed
 * but failed to insert" and "no fresh candidate existed" produced identical
 * rows. The 2026-09-03 run passed 5 candidates through quality and ingested 3;
 * which two failed, and why, was unknowable afterward.
 * What: One small, JSON-serializable record per candidate. `effectiveDate` and
 * `publishedDateSource` are present only for an `ingested` outcome, where the
 * resolver has actually run — see resolveEffectivePublishedDate().
 */
export interface CandidateOutcome {
  url: string;
  discoveredVia: DiscoveredVia;
  sourceDate: string | null;
  provisionalDate: string | null;
  outcome: CandidateOutcomeKind;
  reason?: string;
  // #179: optional so rows written before these fields existed still parse.
  /** Candidate title, when known at the point of recording (bounded). */
  title?: string;
  /** `quality_rejected` only: mean of quality, relevance and credibility, as the assessor computes it. */
  averageScore?: number;
  /** `quality_rejected` only: the assessor's relevance score (0-10). */
  relevanceScore?: number;
  effectiveDate?: string;
  publishedDateSource?: PublishedDateSource;
  // #538: set on every outcome of a candidate that reached the quality assessor; absent otherwise.
  /** Length of the content handed to the assessor (its prompt keeps the first 4000 chars). */
  contentChars?: number;
  /** True when extracted full text replaced the search snippet before assessment. */
  expanded?: boolean;
  // #555: optional so rows written before it still parse.
  /** Why the assessed text was or was not expanded; tells "never flagged" from "attempted and failed". */
  expansion?: ExpansionStatus;
  // #537: optional so rows written before these fields existed still parse.
  /** The pass that returned the URL (recency, primary, vendor, supplementary, brave, feed); absent when unknown. */
  discoveryPass?: DiscoveryPassName;
  /** The search snippet, whitespace collapsed, cut to OUTCOME_SNIPPET_MAX_CHARS; absent when empty. */
  snippet?: string;
}

/**
 * #555: per assessed candidate — `not_flagged`: its text was never judged thin;
 * `expanded`: a full-text fetch replaced it; `failed`: a fetch ran and the text
 * was kept; `not_attempted`: flagged, but the per-run cap or time budget skipped it.
 */
export type ExpansionStatus = "not_flagged" | "expanded" | "failed" | "not_attempted";

/** #179: bound on a persisted candidate title. */
export const OUTCOME_TITLE_MAX_CHARS = 300;
/** #179: bound on a `quality_rejected` reason; far above any realistic LLM rationale. */
export const OUTCOME_QUALITY_REASON_MAX_CHARS = 2000;
/** #537: bound on a persisted search snippet; enough to judge an off-topic drop, 100 entries stay small. */
export const OUTCOME_SNIPPET_MAX_CHARS = 280;

// #552: moved to its own module so provider-billing-errors can use it without an import cycle.
export { cutWithoutLoneSurrogate };

/**
 * Why: #537 — an off-topic drop could not be audited without the text the
 * matcher read.
 * What: The search snippet (`description`, else `content`) with whitespace
 * collapsed and cut to OUTCOME_SNIPPET_MAX_CHARS, or undefined when neither is
 * a non-empty string.
 * Test: `outcomeSnippet` cases in automated-ingestion.candidate-outcomes.test.ts.
 */
export function outcomeSnippet(item: { description?: unknown; content?: unknown }): string | undefined {
  for (const text of [item.description, item.content]) {
    if (typeof text !== "string") continue;
    const clean = text.replace(/\s+/g, " ").trim();
    // #537: a plain substring can halve an emoji; jsonb rejects the lone surrogate.
    if (clean.length > 0) return cutWithoutLoneSurrogate(clean, OUTCOME_SNIPPET_MAX_CHARS);
  }
  return undefined;
}

/**
 * Cap on persisted outcome entries. A run discovers on the order of 20
 * candidates, so 100 covers an operator-widened backfill while keeping the
 * jsonb column small enough that reading a run row stays cheap.
 */
export const CANDIDATE_OUTCOME_LIMIT = 100;

/**
 * #476: how far back a `quality_rejected` outcome keeps its URL out of the LLM
 * assessment. The same off-topic pages were rediscovered and re-scored daily.
 */
export const REJECTED_URL_LOOKBACK_DAYS = 30;

// #476: teaser rule (length OR truncation/boilerplate markers) lives in teaser-detection.ts.
export { TEASER_MAX_CHARS } from "./teaser-detection";
// #555: isDegradedBody gates the direct-fetch retry.
import { isDegradedBody, needsFullText, resolvePublisherUrl, unresolvableHostRule } from "./teaser-detection";
// #476: stores RFC 2822 provider dates as ISO-8601.
import { normalizeSourceDate } from "./source-date.mjs";

/**
 * #476: teaser expansion's own budget inside PIPELINE_TIMEOUT_MS (265 s). One
 * extraction chain can take ~70 s, so expansions are capped per run, each is
 * given up after `perTeaserTimeoutMs`, at most `concurrency` run at once, and
 * none starts once the run is `stopAfterRunMs` old. Over budget keeps the snippet.
 */
export const TEASER_EXPANSION_BUDGET = {
  // #476: 15, not 10 — the marker rule flags more candidates (13 of 20 on the
  // 2026-11-23 run were thin). 15 x 10 s / 3 in flight is ~50 s worst case,
  // inside stopAfterRunMs (120 s) and well inside the 265 s pipeline timeout.
  maxPerRun: 15,
  perTeaserTimeoutMs: 10_000,
  concurrency: 3,
  stopAfterRunMs: 120_000,
} as const;

export type TeaserExpansionBudget = { [K in keyof typeof TEASER_EXPANSION_BUDGET]: number };

/** #516: why a URL is remembered: the quality LLM rejected it, or its article date was stale. */
export type RejectionReason = "quality" | "stale";

/**
 * Why: #476 — the same rejected candidates were re-scored by the LLM every day.
 * What: The URLs recorded as `quality_rejected`, or as `skipped_stale` at insert or at the
 * page-date check (`stale_article_date`), in runs created within `lookbackDays` of `nowMs`,
 * each with its reason (#516). URLs are the raw stored strings, after the 300-char cut
 * recordOutcome() applies. Malformed rows are ignored.
 * Test: `tests/unit/ingestion-rejected-url-memory-476.test.ts`,
 * `tests/unit/ingestion-stale-url-memory.test.ts`.
 */
export function collectRejectedEntries(
  runs: ReadonlyArray<{ createdAt: Date | string | null; candidateOutcomes: unknown }>,
  nowMs: number,
  lookbackDays: number = REJECTED_URL_LOOKBACK_DAYS
): Array<{ url: string; reason: RejectionReason }> {
  const cutoffMs = nowMs - lookbackDays * 24 * 60 * 60 * 1000;
  const rejected: Array<{ url: string; reason: RejectionReason }> = [];
  for (const run of runs) {
    const createdMs = run.createdAt ? new Date(run.createdAt).getTime() : Number.NaN;
    if (!(createdMs >= cutoffMs)) continue;
    if (!Array.isArray(run.candidateOutcomes)) continue;
    for (const entry of run.candidateOutcomes as Array<Partial<CandidateOutcome> | null>) {
      if (typeof entry?.url !== "string") continue;
      if (entry.outcome === "quality_rejected") rejected.push({ url: entry.url, reason: "quality" });
      else if (isInsertStaleOutcome(entry)) rejected.push({ url: entry.url, reason: "stale" });
    }
  }
  return rejected;
}

/** The raw URLs of {@link collectRejectedEntries}; an exact-match set, as before #516. */
export function collectRejectedUrls(
  runs: ReadonlyArray<{ createdAt: Date | string | null; candidateOutcomes: unknown }>,
  nowMs: number,
  lookbackDays: number = REJECTED_URL_LOOKBACK_DAYS
): Set<string> {
  return new Set(collectRejectedEntries(runs, nowMs, lookbackDays).map((entry) => entry.url));
}

/**
 * #516: the rejected-URL memory, matched by URL identity. `readFailed` marks an empty
 * memory that is empty because the read failed, not because nothing was rejected.
 */
export class RejectedUrlMemory {
  private readonly byReason: Record<RejectionReason, UrlIdentityIndex> = {
    quality: new UrlIdentityIndex(),
    stale: new UrlIdentityIndex(),
  };

  constructor(
    entries: ReadonlyArray<{ url: string; reason: RejectionReason }> = [],
    readonly readFailed = false
  ) {
    for (const { url, reason } of entries) this.byReason[reason].add(url);
  }

  /** The reason `url` is remembered under (quality first), and whether only its identity matched. */
  match(url: string): { reason: RejectionReason; identityOnly: boolean } | null {
    for (const reason of ["quality", "stale"] as const) {
      const index = this.byReason[reason];
      if (index.has(url)) return { reason, identityOnly: index.hasOnlyByIdentity(url) };
    }
    return null;
  }
}

/**
 * ar-Tij@1215: a stale refusal at insert, after the quality LLM passed it.
 * Remembered for the same lookback, so the page stops costing a daily LLM call.
 * A gate-stale drop (`source date outside ...`) spent no LLM call and is not remembered.
 */
function isInsertStaleOutcome(entry: Partial<CandidateOutcome> | null): boolean {
  return (
    entry?.outcome === "skipped_stale" &&
    typeof entry.reason === "string" &&
    entry.reason.includes("stale_article_date")
  );
}

/**
 * Why: #132 — the outcome list is diagnostic detail. It must never be able to
 * take down the write that carries the run's terminal status and counters, so
 * every failure mode is forced through one place the caller can guard.
 * What: Caps the list at CANDIDATE_OUTCOME_LIMIT and round-trips it through
 * JSON, which throws on anything the jsonb column could not hold (a circular
 * reference, a value with a throwing toJSON). Callers catch that and persist
 * the rest of the write without this field.
 * Test: `serializeCandidateOutcomes` cases in
 * automated-ingestion.candidate-outcomes.test.ts.
 */
export function serializeCandidateOutcomes(
  outcomes: CandidateOutcome[],
  runCounts?: PersistedRunCounts
): Array<CandidateOutcome | RunCountsRecord> {
  const capped: Array<CandidateOutcome | RunCountsRecord> = outcomes.slice(0, CANDIDATE_OUTCOME_LIMIT);
  // #476: the run-level counts lead the list so the cap never cuts them.
  const withCounts = runCounts ? [{ outcome: RUN_COUNTS_OUTCOME, ...runCounts }, ...capped] : capped;
  return JSON.parse(JSON.stringify(withCounts));
}

/**
 * Why: #476 — teaserExpanded and previouslyRejected lived only in the in-memory
 * run summary, so on 2026-11-22 nobody could tell afterwards whether teaser
 * expansion ran. The run row has no column for them, and a column needs a
 * production migration.
 * What: The two counts, persisted as one leading entry of candidate_outcomes
 * with `outcome = 'run_counts'`. Read back with
 * `SELECT e FROM automated_ingestion_runs r, jsonb_array_elements(r.candidate_outcomes) e WHERE e->>'outcome' = 'run_counts'`.
 * Test: `tests/unit/ingestion-run-counts-persist-476.test.ts`.
 */
// #476: defined in a dependency-free module so non-service readers can skip the entry.
export { RUN_COUNTS_OUTCOME } from "./run-counts-outcome";
import { RUN_COUNTS_OUTCOME } from "./run-counts-outcome";

export interface PersistedRunCounts {
  /** Teaser snippets replaced by extracted full text before assessment. */
  teaserExpanded: number;
  /** #476: teaser fetches that failed or returned no usable text; the snippet was scored. */
  teaserFallback: number;
  /** #560: teasers flagged but skipped by maxPerRun or the time budget; absent on rows before #560. */
  teaserSkipped?: number;
  /** Candidates recorded as `skipped_previously_rejected`. */
  previouslyRejected: number;
  /** #476: result count per discovery pass that completed; absent before #476 or with no pass. */
  discoveryPasses?: DiscoveryPassCounts;
  /** #516: the Run summary's `passes`; absent before #516, with no pass, or when counting failed. */
  passes?: DiscoveryPassStatsByPass;
  /** #516: status and item counts per vendor feed; absent when no feed was read. */
  feeds?: FeedReports;
  /** #516: run-level intake counts (memory by reason, stale before assessment vs at insert, A2 terms). */
  intake?: IntakeCounts;
}

export interface RunCountsRecord extends PersistedRunCounts {
  outcome: typeof RUN_COUNTS_OUTCOME;
}

/**
 * Why: #132 — the two new run-row columns ship in a migration, and a deploy can
 * reach production before that migration is applied. Without this, the first
 * write of either field fails with Postgres 42703 and takes the run's terminal
 * status and every counter down with it, recreating exactly the stuck-'running'
 * rows #124 fixed.
 * What: Returns true only for an undefined-column error naming one of the two
 * columns this issue added. Any other error class — a dropped connection, a
 * constraint violation, an undefined column from unrelated schema drift —
 * returns false, so it still propagates to finalizeRun's retry unchanged.
 * Test: `isUndefinedNewRunColumnError` cases in
 * automated-ingestion.candidate-outcomes.test.ts.
 */
export function isUndefinedNewRunColumnError(error: unknown): boolean {
  if (!isUndefinedColumnError(error)) return false;
  return /candidate_outcomes|articles_skipped_stale/i.test(errorMessageOf(error));
}

/**
 * Why: #134 — createRun() needs the same schema-skew detection updateRun() has,
 * but it cannot name the columns it is guarding against: after the fix its
 * statement lists only columns the deployed database is known to have, so any
 * 42703 it still sees names a column this code did not anticipate.
 * What: Returns true for any Postgres undefined-column error, whatever column it
 * names. `isUndefinedNewRunColumnError` above narrows this to the two columns
 * migration 0013 adds, so updateRun's retry keeps its existing scope.
 * Test: `isUndefinedColumnError` cases in automated-ingestion.create-run.test.ts.
 */
export function isUndefinedColumnError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  const message = errorMessageOf(error);
  return code === "42703" || /undefined[_ ]column/i.test(message);
}

/** Reads an error's `message` when it has a string one, else the empty string. */
function errorMessageOf(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" ? message : "";
}

/**
 * Pulls the column name out of Postgres's `column "x" of relation "y" does not
 * exist` / `column "x" does not exist` text, so a warning can say which column
 * the deployed database is missing instead of dumping the raw error.
 */
function missingColumnName(error: unknown): string | undefined {
  return /column "([^"]+)"/.exec(errorMessageOf(error))?.[1];
}

// ---------------------------------------------------------------------------
// Auto-block gate — see isAutoBlockableError() below.
// ---------------------------------------------------------------------------

/**
 * Why: #125 — https://devin.ai/desktop repeatedly failed extraction with
 * "429 Too Many Requests" and was never added to BLOCKED_DOMAINS, because the
 * only condition checking for this (401/403/"blocked") didn't recognize a
 * rate limit as a source-side refusal. A 429 from an extraction provider
 * means the SAME thing as a 401/403 for this purpose: the source refused to
 * serve the page, so retrying it on every future run wastes an extraction
 * attempt (and, for Tavily Extract, 3 retries with backoff) that will fail
 * again. No retry/backoff system is added here — this only decides whether a
 * failure should mark the domain blocked for the rest of this run (and any
 * warm process after it), the same way 401/403 already did.
 * What: Returns true when `errorMsg` indicates the source itself refused the
 * request (401, 403, 429, or the literal word "blocked"), as opposed to a
 * generic network/timeout/parse failure that says nothing about the source.
 * #367: text only; it cannot tell a provider's own 401 from the site's.
 * autoBlockDomainIfNeeded() judges a provider API error (ProviderApiError) by
 * its type and status first and calls this for site errors only.
 * Test: `isAutoBlockableError` cases in automated-ingestion.rate-limit.test.ts.
 */
export function isAutoBlockableError(errorMsg: string): boolean {
  return (
    errorMsg.includes("401") ||
    errorMsg.includes("403") ||
    errorMsg.includes("429") ||
    errorMsg.toLowerCase().includes("blocked")
  );
}

/**
 * Why: #126 — a 429 is a transient signal (the source's rate limiter cooling
 * down), so it must not block a good source for the life of a warm serverless
 * process. #367 — a 401/403 is no stronger: the 2026-11-01 incident blocked
 * three news sites for good on a 401 that was Tavily's, and a site's own
 * 401/403 can be a short-lived bot wall. Callers must only call this once
 * isAutoBlockableError(errorMsg) is already true.
 * What: Returns "transient" when `errorMsg` carries a status code (401, 403 or
 * 429); the block then expires after AUTO_BLOCK_TTL_MS. Returns "permanent"
 * only for a bare "blocked" refusal with no status code.
 * Test: `classifyAutoBlockReason` cases in automated-ingestion.rate-limit.test.ts.
 */
export function classifyAutoBlockReason(errorMsg: string): "permanent" | "transient" {
  // #367: 401/403 joined 429 as TTL-bounded; only a status-less "blocked" stays permanent.
  const hasStatusSignal = ["401", "403", "429"].some((code) => errorMsg.includes(code));
  return hasStatusSignal ? "transient" : "permanent";
}

/** Most distinct fetch-failure reasons named in the run's fetch summary line. */
const FETCH_FAILURE_REASON_LIMIT = 5;

/**
 * Why: #367 — on 2026-11-01 every extraction failed on a provider 401 and later
 * candidates were skipped as `blocked_domain`, yet `failedFetches` was only
 * logged: `result.errors` stayed empty, so the cron route counted 0 errors.
 * What: One error line naming how many of `attempted` candidates failed content
 * fetch, with a count per reason (at most FETCH_FAILURE_REASON_LIMIT reasons),
 * or undefined when none failed. The run adds it to `errors` after its status
 * is decided, so it changes the error count and error_log, not the status.
 * Test: `summarizeFailedFetches` cases in tests/unit/cron-daily-news-provider-auth-367.test.ts.
 */
export function summarizeFailedFetches(
  failed: ReadonlyArray<{ reason: string }>,
  attempted: number
): string | undefined {
  if (failed.length === 0) return undefined;
  const byReason = new Map<string, number>();
  for (const { reason } of failed) byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  const reasons = [...byReason.entries()]
    .slice(0, FETCH_FAILURE_REASON_LIMIT)
    .map(([reason, count]) => `${reason}=${count}`);
  const more = byReason.size > FETCH_FAILURE_REASON_LIMIT ? ", ..." : "";
  return `${FETCH_FAILURE_PREFIX} ${failed.length} of ${attempted} candidates: ${reasons.join(", ")}${more}`;
}

/**
 * Result of an ingestion run
 */
export interface IngestionResult {
  runId: string;
  status: "completed" | "failed" | "partial";
  articlesDiscovered: number;
  articlesPassedQuality: number;
  articlesIngested: number;
  articlesSkipped: number;
  articlesSkippedSemantic: number;
  /**
   * Discovered articles rejected by the freshness gate — a window-pass
   * candidate whose source published date is older than FRESHNESS_WINDOW_DAYS.
   * A recency-pass candidate is never counted here (#132). Included in
   * `articlesSkipped`; broken out so an all-stale run is diagnosable at a
   * glance instead of looking like an ordinary all-duplicates day. #132 gave
   * it a column of its own (`articles_skipped_stale`, migration 0013) — before
   * that it was computed every run and silently dropped, leaving
   * `articles_ingested = 0` against a positive `articles_discovered` as the
   * only persisted signal.
   */
  articlesSkippedStale: number;
  /**
   * #132: per-candidate dispositions for this run, capped at
   * CANDIDATE_OUTCOME_LIMIT. Persisted to
   * automated_ingestion_runs.candidate_outcomes.
   */
  candidateOutcomes: CandidateOutcome[];
  /** #476: run-level counts persisted as the leading candidate_outcomes entry. */
  persistedRunCounts?: PersistedRunCounts;
  rankingChanges: number;
  estimatedCostUsd: number;
  errors: string[];
  ingestedArticleIds: string[];
  durationMs: number;
}

/**
 * Options for running daily discovery
 */
export interface DailyDiscoveryOptions {
  dryRun?: boolean;
  maxArticles?: number;
  qualityThreshold?: number;
  skipQualityCheck?: boolean; // Skip LLM quality assessment for faster testing
  days?: number; // Number of days to look back for articles (Tavily only)
}

/**
 * Internal search result with fetched content for quality assessment
 */
interface SearchResultWithContent {
  url: string;
  title: string;
  description: string;
  source: string;
  publishedDate: string | null;
  content: string;
  // #132: carried through content prep so the insert path can tell the recency
  // pass from the window pass — see resolveEffectivePublishedDate().
  discoveredVia: DiscoveredVia;
}

/**
 * Automated Ingestion Orchestrator
 * Coordinates the daily news ingestion pipeline
 */
export class AutomatedIngestionService {
  // Lazy-initialized service backing fields (null until first use)
  private _tavilySearchService: TavilySearchService | null = null;
  private _braveSearchService: BraveSearchService | null = null;
  private _articleQualityService: ArticleQualityService | null = null;
  private _articleIngestionService: ArticleIngestionService | null = null;

  // Lazy getters - services are created on first use, not at import time
  private get tavilySearchService(): TavilySearchService {
    if (!this._tavilySearchService) {
      this._tavilySearchService = new TavilySearchService();
    }
    return this._tavilySearchService;
  }

  private get braveSearchService(): BraveSearchService {
    if (!this._braveSearchService) {
      this._braveSearchService = new BraveSearchService();
    }
    return this._braveSearchService;
  }

  private get articleQualityService(): ArticleQualityService {
    if (!this._articleQualityService) {
      this._articleQualityService = new ArticleQualityService();
    }
    return this._articleQualityService;
  }

  private get articleIngestionService(): ArticleIngestionService {
    if (!this._articleIngestionService) {
      this._articleIngestionService = new ArticleIngestionService();
    }
    return this._articleIngestionService;
  }

  // Empty constructor - no eager initialization
  constructor() {
    // Services are lazily initialized via getters when first accessed
  }

  /**
   * Why: #125 — centralizes the "should this domain be auto-blocked" check
   * used at every extraction-failure catch site, so 401/403/429/"blocked" is
   * decided once (isAutoBlockableError) rather than re-implemented per call
   * site with a risk of the conditions drifting apart.
   * What: When `errorMsg` indicates the source refused the request, adds the
   * URL's hostname to BLOCKED_DOMAINS so later URLs from the same domain in
   * this run (and any warm process after it) are skipped before spending
   * another extraction attempt on them. No-op for any other error shape.
   * #126: a 429-only signal (no 401/403/"blocked" alongside it) is blocked
   * transiently — see classifyAutoBlockReason() and blocked-domains.config's
   * AUTO_BLOCK_TTL_MS — instead of for the life of the process.
   * #367: `error` decides first. A provider's own API error (ProviderApiError
   * anywhere in its chain) is judged by its status only: a 429 keeps the #125
   * transient block, and any other status (401/403 from a bad key above all)
   * never blocks the article's domain. Only a non-provider error — a site
   * refusal relayed as text — reaches the text checks.
   * Test: `automated-ingestion.rate-limit.test.ts` and
   * tests/unit/cron-daily-news-provider-auth-367.test.ts.
   */
  private autoBlockDomainIfNeeded(url: string, errorMsg: string, error?: unknown): void {
    let reason: "permanent" | "transient";
    if (isProviderApiError(error)) {
      if (providerApiStatusOf(error) !== 429) return; // #367: the provider failed, not the site
      reason = "transient";
    } else {
      if (!isAutoBlockableError(errorMsg)) return;
      reason = classifyAutoBlockReason(errorMsg);
    }
    try {
      const domain = new URL(url).hostname.replace(/^www\./, "");
      addBlockedDomain(domain, { transient: reason === "transient" });
      loggers.api.warn("[AutomatedIngestion] Auto-blocked domain:", {
        domain,
        reason: errorMsg.substring(0, 100),
        blockType: reason,
      });
    } catch {
      // Ignore URL parsing errors
    }
  }

  /**
   * Why: #476 — relevant articles were rejected on a one-sentence teaser snippet.
   * What: Returns the extractor's full text for `url` when it is longer than the
   * teaser and passes the #477 body guard; otherwise returns the teaser
   * unchanged. Never throws.
   * Test: `tests/unit/ingestion-teaser-extraction-476.test.ts`.
   */
  private async expandTeaser(url: string, teaser: string, timeoutMs: number): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // #476: no billingFailures — a teaser fetch is optional, so its 401/402
      // must not fail the run. Its own stats object keeps it out of the
      // tavily/jina success counts; the caller counts `teaserExpanded`.
      const full = await Promise.race([
        this.fetchArticleContent(url, undefined, undefined),
        new Promise<null>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`teaser extraction timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
      if (!full || full.length <= teaser.length) return teaser;
      // #476: a boilerplate page (consent wall) must not replace the teaser.
      assertArticleBody(full);
      return full;
    } catch (error) {
      loggers.api.warn("[AutomatedIngestion] Teaser extraction failed; assessing the snippet", {
        url: url.substring(0, 100),
        error: error instanceof Error ? error.message : String(error),
      });
      return teaser;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** #476: overridable in tests only. */
  private teaserBudget: TeaserExpansionBudget = { ...TEASER_EXPANSION_BUDGET };

  /**
   * Why: #476 (review) — serial, unbounded expansion could exhaust the 265 s
   * pipeline timeout and end the run with zero yield.
   * What: Expands up to `maxPerRun` teasers with at most `concurrency` in
   * flight; no expansion starts once `Date.now() - runStartMs` reaches
   * `stopAfterRunMs`. Each entry's `content` is replaced in place only when
   * expandTeaser returns longer text. Returns how many were replaced, how
   * many fell back to the snippet (#476), and how many no fetch reached (#560).
   * Test: `tests/unit/ingestion-teaser-extraction-476.test.ts`.
   */
  private async expandTeasers(
    entries: Array<{ url: string; content: string }>,
    runStartMs: number,
    unexpandedUrls?: Set<string>,
    attemptedUrls?: Set<string> // #555: URLs whose fetch started, for `expansion`
  ): Promise<{ expanded: number; fallback: number; skipped: number }> {
    const budget = this.teaserBudget;
    const queue = entries.slice(0, budget.maxPerRun);
    let expanded = 0;
    let fallback = 0; // #476: fetch attempted, snippet kept
    let attempted = 0; // #560: the rest were skipped by maxPerRun or stopAfterRunMs
    // #476: every teaser starts unexpanded (capped, time-cut and failed alike) and
    // is cleared only when a fetch replaced its content; kept out of the lookback.
    for (const entry of entries) unexpandedUrls?.add(entry.url);
    const worker = async (): Promise<void> => {
      for (let entry = queue.shift(); entry; entry = queue.shift()) {
        if (Date.now() - runStartMs >= budget.stopAfterRunMs) return;
        const teaser = entry.content;
        attemptedUrls?.add(entry.url); // #555
        attempted++; // #560
        entry.content = await this.expandTeaser(entry.url, teaser, budget.perTeaserTimeoutMs);
        if (entry.content !== teaser) {
          expanded++;
          unexpandedUrls?.delete(entry.url);
        } else {
          fallback++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, budget.concurrency) }, worker));
    // #560: one per entry whose `expansion` outcome reads `not_attempted`.
    return { expanded, fallback, skipped: entries.length - attempted };
  }

  /**
   * Fetch article content from URL for quality assessment
   * Extraction chain: Tavily Extract → Jina Reader → Basic HTML fetch
   * Returns null if all methods fail (graceful degradation)
   */
  private async fetchArticleContent(
    url: string,
    extractionStats?: { tavilySuccess: number; jinaSuccess: number; basicSuccess: number; allFailed: number },
    billingFailures?: ProviderBillingFailures
  ): Promise<string | null> {
    // Method 1: Try Tavily Extract first (optimized for news content)
    if (tavilyExtractService.isAvailable()) {
      try {
        loggers.api.info("[AutomatedIngestion] Attempting Tavily Extract for:", {
          url: url.substring(0, 100),
        });

        const content = await tavilyExtractService.extractContent(url, {
          extract_depth: 'basic',
          format: 'markdown',
          timeout: 10,
          chunks_per_source: 5,
        });

        if (content && content.length > 100) {
          loggers.api.info("[AutomatedIngestion] Tavily Extract success", {
            url: url.substring(0, 100),
            contentLength: content.length,
            method: "tavily_extract",
          });
          if (extractionStats) extractionStats.tavilySuccess++;
          return content;
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : "Unknown error";
        loggers.api.warn("[AutomatedIngestion] Tavily Extract failed, trying Jina Reader", {
          url: url.substring(0, 100),
          error: errorMsg,
        });
        // #125: extractContent() now throws once its retries are exhausted
        // (tavily-extract.service.ts), so this is where a Devin.ai-style 429
        // is actually observable — check it here, not just in the outer
        // catch below, which this per-method try/catch never lets errors
        // reach.
        this.autoBlockDomainIfNeeded(url, errorMsg, error); // #367: pass the typed error
        // #167: a 402 here fails the run; #367: so does Tavily's own 401/403.
        billingFailures?.note("tavily", errorMsg, providerApiStatusOf(error));
        // Fall through to Jina Reader
      }
    }

    // Method 2: Try Jina Reader as second fallback
    if (jinaReaderService.isAvailable()) {
      try {
        loggers.api.info("[AutomatedIngestion] Attempting Jina Reader for:", {
          url: url.substring(0, 100),
        });

        const result = await jinaReaderService.fetchArticle(url);

        if (result.content && result.content.length > 100) {
          loggers.api.info("[AutomatedIngestion] Jina Reader success", {
            url: url.substring(0, 100),
            contentLength: result.content.length,
            method: "jina_reader",
          });
          if (extractionStats) extractionStats.jinaSuccess++;
          return result.content;
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : "Unknown error";
        loggers.api.warn("[AutomatedIngestion] Jina Reader failed, trying basic HTML fetch", {
          url: url.substring(0, 100),
          error: errorMsg,
        });
        // #125: see the matching comment in the Tavily Extract catch above.
        this.autoBlockDomainIfNeeded(url, errorMsg, error); // #367: pass the typed error
        // #167: a 402 here fails the run; #367: so does Jina's own 401/403.
        billingFailures?.note("jina", errorMsg, providerApiStatusOf(error));
        // Fall through to basic fetch
      }
    }

    // Method 3: Fallback to basic HTML fetch
    try {
      loggers.api.info("[AutomatedIngestion] Using basic HTML fetch for:", {
        url: url.substring(0, 100),
      });

      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; AINewsBot/1.0)",
        },
        signal: AbortSignal.timeout(10000), // 10 second timeout
      });

      if (!response.ok) {
        loggers.api.warn("[AutomatedIngestion] Failed to fetch article", {
          url: url.substring(0, 100),
          status: response.status,
        });
        if (extractionStats) extractionStats.allFailed++;
        return null;
      }

      const html = await response.text();

      // Basic content extraction - strip HTML tags and get text
      const textContent = html
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .substring(0, 8000); // Limit content length

      if (textContent && textContent.length > 100) {
        loggers.api.info("[AutomatedIngestion] Basic HTML fetch success", {
          url: url.substring(0, 100),
          contentLength: textContent.length,
          method: "basic_html",
        });
        if (extractionStats) extractionStats.basicSuccess++;
        return textContent;
      }

      if (extractionStats) extractionStats.allFailed++;
      return null;
    } catch (error) {
      loggers.api.warn("[AutomatedIngestion] All extraction methods failed", {
        url: url.substring(0, 100),
        error: error instanceof Error ? error.message : "Unknown error",
        method: "all_failed",
      });
      if (extractionStats) extractionStats.allFailed++;
      return null;
    }
  }

  /**
   * Pipeline-level timeout for the entire daily discovery run.
   * Prevents indefinite hangs (e.g., when downstream services like
   * OpenRouter stall on individual requests).
   *
   * #160: ingestion gets as much of the cron route's 300 s `maxDuration` as
   * is safe, while still firing before Vercel kills the function (which
   * would leave the run row "running"). 265 s = 300 s − 20 s route margin
   * (cache invalidation) − 10 s bounded failed-run write
   * (`FAILED_RUN_WRITE_TIMEOUT_MS`) − 5 s for the response. #182: the route
   * no longer runs a summary step after ingestion.
   */
  private static readonly PIPELINE_TIMEOUT_MS = 265 * 1000;

  /**
   * #160: upper bound on the timeout path's failed-run write, so a hung
   * database cannot push the function past `maxDuration`.
   */
  private static readonly FAILED_RUN_WRITE_TIMEOUT_MS = 10 * 1000;

  /**
   * Run daily discovery pipeline with overall timeout guard.
   *
   * Wraps the core pipeline in a Promise.race against PIPELINE_TIMEOUT_MS.
   * On timeout, the in-flight run record is marked as "failed" with a
   * timeout error so the database does not leave stale "running" rows.
   */
  async runDailyDiscovery(options?: DailyDiscoveryOptions): Promise<IngestionResult> {
    const startTime = Date.now();
    const isDryRun = options?.dryRun ?? false;

    // Track the run id created inside executeDailyDiscovery so the
    // timeout handler can mark it failed in the DB.
    const runIdRef: { current: string } = { current: "" };
    // #172: stage counts the pipeline fills in as it goes, read by the run summary.
    const runCounts = emptyRunCounts();

    try {
      const result = await Promise.race([
        // #325: ledger rows written during the run link to its run row.
        runWithUsageRun(
          () => runIdRef.current,
          () => this.executeDailyDiscovery(options, startTime, runIdRef, runCounts)
        ),
        new Promise<IngestionResult>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `Pipeline timeout: exceeded ${AutomatedIngestionService.PIPELINE_TIMEOUT_MS / 1000}s`
                )
              ),
            AutomatedIngestionService.PIPELINE_TIMEOUT_MS
          )
        ),
      ]);
      // #172: logged after the race settles, so it runs once and before the route answers.
      logRunSummary({ ...result, dryRun: isDryRun }, runCounts);
      logRejectedCandidates(result.candidateOutcomes); // #516
      return result;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Unknown pipeline error";
      loggers.api.error("[AutomatedIngestion] Pipeline failed (top-level)", {
        error: errorMsg,
        runId: runIdRef.current,
      });

      // #124: best-effort, via the same retrying/never-throwing helper used
      // by executeDailyDiscovery's own finalization — mark the run as
      // failed so it doesn't stay "running". This fires on the
      // Promise.race timeout path (PIPELINE_TIMEOUT_MS) and on any error
      // that somehow escapes executeDailyDiscovery's own try/catch/finally.
      const errors = [errorMsg];
      if (!isDryRun && runIdRef.current && !runIdRef.current.startsWith("dry-run")) {
        // #160: bounded by FAILED_RUN_WRITE_TIMEOUT_MS; a write that fails or
        // hangs is reported in the result instead of holding the function.
        let writeTimer: ReturnType<typeof setTimeout> | undefined;
        const persisted = await Promise.race([
          this.finalizeRun(runIdRef.current, { status: "failed", errors: [errorMsg] }),
          new Promise<false>((resolve) => {
            writeTimer = setTimeout(
              () => resolve(false),
              AutomatedIngestionService.FAILED_RUN_WRITE_TIMEOUT_MS
            );
          }),
        ]);
        clearTimeout(writeTimer);
        if (!persisted) {
          errors.push(
            `Run row persistence failed or timed out (runId=${runIdRef.current}); the automated_ingestion_runs row may still read "running".`
          );
        }
      }

      const failedResult: IngestionResult = {
        runId: runIdRef.current,
        status: "failed",
        articlesDiscovered: 0,
        articlesPassedQuality: 0,
        articlesIngested: 0,
        articlesSkipped: 0,
        articlesSkippedSemantic: 0,
        articlesSkippedStale: 0,
        candidateOutcomes: [],
        rankingChanges: 0,
        estimatedCostUsd: 0,
        errors,
        ingestedArticleIds: [],
        durationMs: Date.now() - startTime,
      };
      // #172: the timeout path still reports the counts the pipeline reached.
      logRunSummary({ ...failedResult, dryRun: isDryRun }, runCounts);
      return failedResult;
    }
  }

  /**
   * Core daily discovery pipeline implementation.
   * Extracted from runDailyDiscovery so a Promise.race timeout can wrap it.
   */
  private async executeDailyDiscovery(
    options: DailyDiscoveryOptions | undefined,
    startTime: number,
    runIdRef: { current: string },
    runCounts: IngestionRunCounts = emptyRunCounts() // #172: filled for the run summary
  ): Promise<IngestionResult> {
    const isDryRun = options?.dryRun ?? false;
    const maxArticles = options?.maxArticles ?? 20;

    loggers.api.info("[AutomatedIngestion] Starting daily discovery", {
      dryRun: isDryRun,
      maxArticles,
    });

    const errors: string[] = [];
    const ingestedArticleIds: string[] = [];
    let articlesDiscovered = 0;
    let articlesPassedQuality = 0;
    let articlesIngested = 0;
    let articlesSkipped = 0;
    let articlesSkippedSemantic = 0;
    let articlesSkippedStale = 0;
    // #476: kept for the run row; extractionStats is scoped to one branch.
    let teaserExpandedCount = 0;
    let teaserFallbackCount = 0; // #476
    // #476: one count per discovery pass; logged now, persisted in `finally`.
    const discoveryPassCounts: DiscoveryPassCounts = {};
    // #516: stage counts per pass, written to runCounts.passes for the Run summary.
    const passFunnel = new DiscoveryPassFunnel(runCounts);
    const noteDiscoveryPass: DiscoveryPassListener = (pass, count, report) => {
      loggers.api.info(formatDiscoveryPassLine(pass, count));
      if (count !== null) discoveryPassCounts[pass] = count;
      passFunnel.notePass(pass, count, report); // #516
    };
    // #132: per-candidate dispositions, so a zero-yield run can be read back
    // as "no fresh candidate existed" vs "one existed and failed to insert".
    const candidateOutcomes: CandidateOutcome[] = [];
    // #538: per assessed URL, the content length the assessor saw and whether it was expanded text.
    const assessedContentByUrl = new Map<
      string,
      { contentChars: number; expanded: boolean; expansion: ExpansionStatus } // #555: expansion
    >();
    // #537: per discovered URL, its pass and search snippet, fixed before any stage rewrites content.
    const discoveryByUrl = new Map<string, { discoveryPass?: DiscoveryPassName; snippet?: string }>();
    // #167: provider billing errors seen anywhere in this run; any one fails it.
    const billingFailures = new ProviderBillingFailures();
    // #367: the content-fetch failure line, added to `errors` in `finally`.
    let fetchFailureSummary: string | undefined;
    // #516: set when every search provider failed but feed items kept the run going.
    let searchFailure: string | undefined;
    // #596: set when one search provider failed and another answered.
    let searchFallbackLine: string | undefined;
    let rankingChanges = 0;
    let estimatedCostUsd = 0;
    let runId = "";
    // #124: every branch below assigns its IngestionResult here on the way
    // out (`return (pipelineResult = result)`) instead of persisting it
    // itself. The `finally` block is the single place that actually writes
    // to the run row — see the comment there and finalizeRun().
    let pipelineResult: IngestionResult | undefined;

    try {
      // Step 1: Create ingestion run record (skip in dry run)
      if (!isDryRun) {
        runId = await this.createRun("daily_news");
        loggers.api.info("[AutomatedIngestion] Created run record", { runId });
      } else {
        runId = `dry-run-${Date.now()}`;
        loggers.api.info("[AutomatedIngestion] Dry run mode - no database record created");
      }
      runIdRef.current = runId;

      // Check that at least one search provider is configured.
      const useTavily = this.tavilySearchService.isConfigured();
      const useBrave = this.braveSearchService.isAvailable();

      if (!useTavily && !useBrave) {
        const errorMsg = "No search API configured (Tavily or Brave) - cannot discover articles";
        loggers.api.error("[AutomatedIngestion] " + errorMsg);
        errors.push(errorMsg);

        const result: IngestionResult = {
          runId,
          status: "failed",
          articlesDiscovered: 0,
          articlesPassedQuality: 0,
          articlesIngested: 0,
          articlesSkipped: 0,
          articlesSkippedSemantic: 0,
          articlesSkippedStale: 0,
          candidateOutcomes,
          rankingChanges: 0,
          estimatedCostUsd: 0,
          errors,
          ingestedArticleIds: [],
          durationMs: Date.now() - startTime,
        };

        // #124: persistence happens once, in the `finally` block below.
        return (pipelineResult = result);
      }

      // Step 2: Discover articles with resilient provider fallback.
      // Tries Tavily first (when configured); on a RUNTIME provider failure
      // (402/401/403/429/5xx/network/timeout) it automatically fails over to
      // Brave within the same run instead of failing the whole pipeline.
      // `usedProvider` reflects the provider that actually returned results, so
      // downstream discoverySource metadata stays accurate.
      // #516: the feeds are read beside the searches, outside the provider fallback, so neither can
      // fail the other. fetchDiscoveryFeeds never rejects.
      const feedsRead = fetchDiscoveryFeeds();
      let providerResults: SearchResult[] = [];
      let usedProvider: SearchProvider | null = null;
      let searchError: unknown;
      const failedProviders: string[] = []; // #596
      const noteProviderFailure: ProviderFailureListener = (provider, message, status) => {
        failedProviders.push(`${provider}: ${message}`);
        (runCounts.searchProviderFailures ??= []).push({ provider, status });
      };
      try {
        ({ results: providerResults, provider: usedProvider } =
          await this.discoverArticles(options, billingFailures, noteDiscoveryPass, noteProviderFailure)); // #476, #596
        if (failedProviders.length > 0) {
          searchFallbackLine = `${SEARCH_FALLBACK_PREFIX}: ${failedProviders.join(" | ")}`; // #596
        }
      } catch (error) {
        searchError = error; // #516: rethrown below unless a feed item can still be processed
      }

      // #476: unwrap google.com/url?... redirects to the publisher URL before fetch and dedup.
      // #516: userinfo (`https://press@openai.com/...`) is dropped before any fetch; Tavily Extract refuses it.
      // #575: an over-long URL is dropped and counted here, before any query parse (`searchParams`,
      // first read by resolvePublisherUrl). #586: the providers already ran `new URL()` on it
      // (tavily-search, brave-search); that parse is linear, and only the query parse is slow.
      const urlLengthOk = providerResults.filter(
        (result) => typeof result.url !== "string" || result.url.length <= SEARCH_URL_MAX_CHARS
      );
      runCounts.droppedLongUrl = providerResults.length - urlLengthOk.length;
      if (runCounts.droppedLongUrl > 0) {
        loggers.api.warn("[AutomatedIngestion] Search results dropped: URL too long", {
          count: runCounts.droppedLongUrl,
          maxChars: SEARCH_URL_MAX_CHARS,
        });
      }
      providerResults = urlLengthOk;
      for (const result of providerResults) result.url = stripUserinfo(resolvePublisherUrl(result.url));
      // #476: the gate no longer shares the provider window. A short daily
      // provider window (3) must not narrow the gate below 14; an
      // operator-widened backfill (`--days=30`) still widens it.
      const freshnessWindowDays = Math.max(FRESHNESS_WINDOW_DAYS, options?.days ?? 0);
      const nowMs = Date.now();
      const trackedToolNames = await loadTrackedToolNames();
      const { merged: searchResults, entered: feedItems } = this.addFeedCandidates(
        await feedsRead,
        providerResults,
        trackedToolNames,
        (result) =>
          unresolvableHostRule(result.url) === null &&
          prefilterCandidates([result], trackedToolNames).kept.length === 1 &&
          passesFreshnessGate(result, nowMs, freshnessWindowDays),
        runCounts,
        noteDiscoveryPass
      ); // #516
      if (searchError !== undefined) {
        if (feedItems.length === 0) throw searchError;
        searchFailure = `Pipeline error: ${searchError instanceof Error ? searchError.message : "Unknown error"}`;
      }
      const feedUrls = new Set(feedItems.map((item) => item.url)); // #516
      passFunnel.attribute(searchResults); // #516: after the rewrite, so later stages match by URL
      // #537: first object per URL wins, as in the funnel; empty fields are omitted.
      for (const result of searchResults) {
        if (typeof result.url !== "string" || discoveryByUrl.has(result.url)) continue;
        const discoveryPass = passFunnel.passOf(result.url);
        const snippet = outcomeSnippet(result);
        discoveryByUrl.set(result.url, {
          ...(discoveryPass ? { discoveryPass } : {}),
          ...(snippet ? { snippet } : {}),
        });
      }

      articlesDiscovered = searchResults.length;
      runCounts.discovered = articlesDiscovered; // #172
      loggers.api.info("[AutomatedIngestion] Discovered articles", {
        count: articlesDiscovered,
        searchEngine: usedProvider,
      });

      if (articlesDiscovered === 0) {
        loggers.api.info("[AutomatedIngestion] No articles discovered, completing run");
        const result: IngestionResult = {
          runId,
          status: "completed",
          articlesDiscovered: 0,
          articlesPassedQuality: 0,
          articlesIngested: 0,
          articlesSkipped: 0,
          articlesSkippedSemantic: 0,
          articlesSkippedStale: 0,
          candidateOutcomes,
          rankingChanges: 0,
          estimatedCostUsd: 0,
          errors: [],
          ingestedArticleIds: [],
          durationMs: Date.now() - startTime,
        };

        // #124: persistence happens once, in the `finally` block below.
        return (pipelineResult = result);
      }

      // Freshness gate: stale source dates must not count as healthy yield — Aug 2026 outage
      //
      // Step 2b: drop candidates whose SOURCE published date is older than
      // FRESHNESS_WINDOW_DAYS, BEFORE any paid work (content extraction, LLM
      // quality assessment) is spent on them. A stale article is skipped
      // outright rather than ingested behind a flag: with a months-old
      // publishedDate it would never surface in any publishedDate-ordered or
      // -filtered view, so the row would be dead weight that still costs an
      // extraction call and an LLM analysis. Skipping keeps it out of
      // `articlesIngested` and out of the articles table.
      //
      // #125: sort freshest-source-date-first BEFORE either downstream cap
      // (content-prep slice below, and the final maxArticles slice) so a
      // same-day article can't be crowded out by an older, higher-relevance
      // one — see sortByFreshness().
      // #132: a recency-pass candidate is never dropped for a stale Tavily
      // date, and the sort key is the provisional date rather than the raw
      // provider one — see passesFreshnessGate() and sortByFreshness().
      const recordOutcome = (
        item: {
          url: string;
          publishedDate: string | null | undefined;
          discoveredVia?: DiscoveredVia;
          title?: string;
        },
        outcome: CandidateOutcomeKind,
        reason?: string,
        extra?: {
          effectiveDate?: string;
          publishedDateSource?: PublishedDateSource;
          averageScore?: number;
          relevanceScore?: number;
        }
      ): void => {
        if (candidateOutcomes.length >= CANDIDATE_OUTCOME_LIMIT) return;
        const provisionalMs = provisionalPublishedDateMs(item, nowMs, freshnessWindowDays);
        candidateOutcomes.push({
          // #550: surrogate-safe cut; jsonb rejects a lone surrogate. Must match wasRejected's key.
          url: cutWithoutLoneSurrogate(item.url, 300),
          discoveredVia: discoveredViaOf(item),
          sourceDate: normalizeSourceDate(item.publishedDate), // #476: ISO when it parses, else raw
          provisionalDate: Number.isNaN(provisionalMs)
            ? null
            : new Date(provisionalMs).toISOString(),
          outcome,
          // #179: a quality rejection's rationale is the whole point of the record.
          ...(reason
            ? {
                // #550: a plain substring can halve an emoji; jsonb rejects the lone surrogate.
                reason: cutWithoutLoneSurrogate(
                  reason,
                  outcome === "quality_rejected" || outcome === "quality_rejected_unexpanded"
                    ? OUTCOME_QUALITY_REASON_MAX_CHARS
                    : 120
                ),
              }
            : {}),
          // #537: same surrogate-safe cut as the snippet; jsonb rejects a lone surrogate.
          ...(item.title ? { title: cutWithoutLoneSurrogate(item.title, OUTCOME_TITLE_MAX_CHARS) } : {}),
          ...discoveryByUrl.get(item.url), // #537: pass and bounded snippet
          ...assessedContentByUrl.get(item.url), // #538: assessed candidates only
          ...extra,
        });
      };

      // #476: drop aggregator/wrapper URLs that resolvePublisherUrl could not
      // unwrap, before the freshness gate and every paid step. Each one is
      // recorded, so none disappears silently.
      const resolvableResults: typeof searchResults = [];
      let unresolvableHostCount = 0;
      for (const result of searchResults) {
        const hostRule = unresolvableHostRule(result.url);
        if (hostRule === null) {
          resolvableResults.push(result);
          continue;
        }
        unresolvableHostCount++;
        recordOutcome(
          { ...result, url: typeof result.url === "string" ? result.url : "" },
          "skipped_unresolvable_host",
          hostRule
        );
      }
      if (unresolvableHostCount > 0) {
        loggers.api.info("[AutomatedIngestion] Dropped unresolvable aggregator URLs", {
          dropped: unresolvableHostCount,
          remaining: resolvableResults.length,
        });
      }

      // #537: drop index/archive/homepage results (every pass) and, since #516, results outside the
      // coding scope from every pass (not only recency) before the freshness gate and every LLM
      // call. A vendor-domain host is in scope. Each drop is recorded with its own reason and
      // counted per pass.
      const prefilter = prefilterCandidates(resolvableResults, trackedToolNames);
      // #516: A2 terms per pass, over the candidates the scope rule evaluated.
      passFunnel.count("a2Denominator", prefilter.evaluated.map((e) => e.item));
      passFunnel.count("vendorDomain", prefilter.evaluated.filter((e) => e.vendorDomain).map((e) => e.item));
      passFunnel.count("namesTrackedTool", prefilter.evaluated.filter((e) => e.namesTrackedTool).map((e) => e.item));
      runCounts.a2Denominator = prefilter.evaluated.length;
      runCounts.vendorDomain = prefilter.evaluated.filter((e) => e.vendorDomain).length;
      runCounts.namesTrackedTool = prefilter.evaluated.filter((e) => e.namesTrackedTool).length;
      runCounts.scopeFilterErrors = prefilter.scopeErrors;
      if (prefilter.scopeErrors > 0) {
        loggers.api.warn("[AutomatedIngestion] Coding-scope rule failed; candidates kept", {
          kept: prefilter.scopeErrors,
        });
      }
      const indexPageDrops = prefilter.dropped.filter((d) => d.outcome === "skipped_index_page");
      const offTopicDrops = prefilter.dropped.filter((d) => d.outcome === "skipped_off_topic");
      for (const drop of prefilter.dropped) recordOutcome(drop.item, drop.outcome, drop.reason);
      runCounts.droppedIndexPage = indexPageDrops.length;
      runCounts.droppedOffTopic = offTopicDrops.length;
      passFunnel.count("droppedIndexPage", indexPageDrops.map((d) => d.item));
      passFunnel.count("droppedOffTopic", offTopicDrops.map((d) => d.item));
      const prefilterDropCount = prefilter.dropped.length;
      if (prefilterDropCount > 0) {
        loggers.api.info("[AutomatedIngestion] Dropped index pages and out-of-scope results", {
          indexPages: indexPageDrops.length,
          offTopic: offTopicDrops.length,
          remaining: prefilter.kept.length,
        });
      }

      const staleResults = prefilter.kept.filter(
        (r) => !passesFreshnessGate(r, nowMs, freshnessWindowDays)
      );
      for (const stale of staleResults) {
        recordOutcome(stale, "skipped_stale", `source date outside ${freshnessWindowDays}d window`);
      }
      const freshResults = sortByFreshness(
        prefilter.kept.filter((r) => passesFreshnessGate(r, nowMs, freshnessWindowDays)), // #537
        nowMs,
        freshnessWindowDays
      );
      articlesSkippedStale = staleResults.length;
      runCounts.stale = articlesSkippedStale; // #172
      runCounts.candidates = freshResults.length; // #172
      passFunnel.count("stale", staleResults); // #516
      runCounts.staleBeforeAssessment = staleResults.length; // #516: the page-date check adds to it
      passFunnel.count("staleBeforeAssessment", staleResults); // #516
      passFunnel.count("candidates", freshResults); // #516

      if (articlesSkippedStale > 0) {
        loggers.api.warn("[AutomatedIngestion] Filtered stale articles", {
          stale: articlesSkippedStale,
          remaining: freshResults.length,
          freshnessWindowDays,
        });
      }

      // Every discovered article was stale. Complete with zero yield rather than
      // reporting a healthy run: `articles_ingested = 0` against a positive
      // `articles_discovered` is what makes this distinguishable in
      // automated_ingestion_runs, and three such runs in a row trip
      // ZERO_YIELD_STREAK in scripts/check-ingestion-gap.mjs.
      if (freshResults.length === 0) {
        loggers.api.warn(
          "[AutomatedIngestion] All discovered articles failed the freshness gate, completing run with zero yield",
          { articlesDiscovered, freshnessWindowDays }
        );
        const result: IngestionResult = {
          runId,
          status: "completed",
          articlesDiscovered,
          articlesPassedQuality: 0,
          articlesIngested: 0,
          articlesSkipped: articlesSkippedStale + unresolvableHostCount + prefilterDropCount, // #476, #537
          articlesSkippedSemantic: 0,
          articlesSkippedStale,
          candidateOutcomes,
          rankingChanges: 0,
          estimatedCostUsd: 0,
          errors: [],
          ingestedArticleIds: [],
          durationMs: Date.now() - startTime,
        };

        // #124: persistence happens once, in the `finally` block below.
        return (pipelineResult = result);
      }

      // Step 3: Filter URL duplicates
      // #516: one article under several URLs (locale, tracking parameter, date path) is kept once.
      const identity = dedupeByIdentity(freshResults);
      for (const duplicate of identity.dropped) {
        recordOutcome(duplicate, "skipped_duplicate", "same article as another candidate (URL identity)");
      }
      const uniqueResults = identity.kept;
      const urls = uniqueResults.map((r) => r.url);
      const existingUrls = await this.checkDuplicates(urls);
      const articlesWithoutUrlDuplicates = uniqueResults.filter((r) => !existingUrls.has(r.url));
      const urlDuplicatesCount = freshResults.length - articlesWithoutUrlDuplicates.length;
      runCounts.urlDuplicates = urlDuplicatesCount; // #172
      const urlDuplicateItems = [...identity.dropped, ...uniqueResults.filter((r) => existingUrls.has(r.url))];
      passFunnel.count("urlDuplicates", urlDuplicateItems); // #516
      // #132: record which candidate died where, not just how many.
      for (const duplicate of uniqueResults.filter((r) => existingUrls.has(r.url))) {
        recordOutcome(duplicate, "skipped_duplicate", "source URL already ingested");
      }
      loggers.api.info("[AutomatedIngestion] Filtered URL duplicates", {
        duplicates: urlDuplicatesCount,
        remaining: articlesWithoutUrlDuplicates.length,
      });

      // #476: a URL the LLM rejected in a recent run is not re-assessed.
      // #516: matched by URL identity, so a locale or tracking-parameter variant of a rejected URL
      // is skipped too. A hit the raw URL would have missed is counted as `rememberedByIdentityOnly`.
      const rejectedMemory = await this.getRecentlyRejectedUrls(nowMs);
      runCounts.rejectedMemoryReadFailed = rejectedMemory.readFailed;
      const memoryHitOf = (r: { url: string }) =>
        // #550: same cut as recordOutcome's url, so a stored key still matches.
        rejectedMemory.match(cutWithoutLoneSurrogate(r.url, 300));
      const rejectedHits = articlesWithoutUrlDuplicates.flatMap((r) => {
        const hit = memoryHitOf(r);
        return hit ? [{ item: r, ...hit }] : [];
      });
      const hitUrls = new Set(rejectedHits.map((h) => h.item.url));
      const notPreviouslyRejected = articlesWithoutUrlDuplicates.filter((r) => !hitUrls.has(r.url));
      for (const { item, reason } of rejectedHits) {
        recordOutcome(
          item,
          "skipped_previously_rejected",
          reason === "quality"
            ? `quality_rejected within ${REJECTED_URL_LOOKBACK_DAYS}d`
            : `stale_article_date within ${REJECTED_URL_LOOKBACK_DAYS}d`
        );
      }
      const previouslyRejectedCount = rejectedHits.length;
      runCounts.previouslyRejected = previouslyRejectedCount;
      runCounts.previouslyRejectedQuality = rejectedHits.filter((h) => h.reason === "quality").length; // #516
      runCounts.previouslyRejectedStale = rejectedHits.filter((h) => h.reason === "stale").length; // #516
      runCounts.rememberedByIdentityOnly = rejectedHits.filter((h) => h.identityOnly).length; // #516
      passFunnel.count("previouslyRejected", rejectedHits.map((h) => h.item)); // #516

      // Step 3b: Filter semantic duplicates (same story, different source)
      // "First wins" - keep only the first article per topic
      const recentArticles = await this.getRecentArticleTitles(7); // Last 7 days
      const newArticles = await this.filterSemanticDuplicates(
        notPreviouslyRejected,
        recentArticles,
        runCounts
      );
      articlesSkippedSemantic = notPreviouslyRejected.length - newArticles.length;
      runCounts.semanticDuplicates = articlesSkippedSemantic; // #172
      // #476: unresolvable aggregator URLs count as skipped too.
      articlesSkipped =
        unresolvableHostCount +
        prefilterDropCount + // #537
        articlesSkippedStale +
        urlDuplicatesCount +
        previouslyRejectedCount +
        articlesSkippedSemantic;
      // #132: record which candidate died where, not just how many.
      const survivingUrls = new Set(newArticles.map((a) => a.url));
      for (const dropped of notPreviouslyRejected.filter((a) => !survivingUrls.has(a.url))) {
        recordOutcome(dropped, "skipped_semantic", "semantic duplicate of a recent article");
      }

      loggers.api.info("[AutomatedIngestion] Filtered all duplicates", {
        staleArticles: articlesSkippedStale,
        urlDuplicates: urlDuplicatesCount,
        semanticDuplicates: articlesSkippedSemantic,
        totalSkipped: articlesSkipped,
        remaining: newArticles.length,
      });

      if (newArticles.length === 0) {
        loggers.api.info("[AutomatedIngestion] All articles are duplicates, completing run");
        const result: IngestionResult = {
          runId,
          status: "completed",
          articlesDiscovered,
          articlesPassedQuality: 0,
          articlesIngested: 0,
          articlesSkipped,
          articlesSkippedSemantic,
          articlesSkippedStale,
          candidateOutcomes,
          rankingChanges: 0,
          estimatedCostUsd: 0,
          errors: [],
          ingestedArticleIds: [],
          durationMs: Date.now() - startTime,
        };

        // #124: persistence happens once, in the `finally` block below.
        return (pipelineResult = result);
      }

      // Step 4: Prepare articles with content for quality assessment
      // Tavily results already include content, so we can skip fetching for those
      loggers.api.info("[AutomatedIngestion] Preparing article content for quality assessment...");
      const articlesWithContent: SearchResultWithContent[] = [];
      const failedFetches: Array<{ url: string; reason: string }> = [];

      // Track extraction method statistics
      const extractionStats = {
        tavilySuccess: 0,
        jinaSuccess: 0,
        basicSuccess: 0,
        allFailed: 0,
        usedTavilySearchContent: 0,
        teaserExpanded: 0, // #476
        teaserFallback: 0, // #476
      };
      // #476: teaser snippets, expanded after the loop under TEASER_EXPANSION_BUDGET.
      const teaserEntries: SearchResultWithContent[] = [];
      // #476: URLs whose full-text fetch was attempted and failed.
      const unexpandedUrls = new Set<string>();
      // #555: URLs whose full-text fetch started (cap and time budget not hit).
      const attemptedUrls = new Set<string>();

      // #516: the page's own date, read before any extract or LLM call. A page dated outside the
      // window is recorded as stale (remembered for the lookback, so every variant of it is skipped
      // later) and its slot goes to the next candidate. An unreadable page, or a collaborator with
      // no probe, keeps today's path: the insert-time check decides.
      const probePage = this.articleIngestionService.probePageDate?.bind(this.articleIngestionService);
      const pageGate = probePage
        ? await gateStalePages(newArticles, {
            cap: maxArticles * 2,
            windowDays: freshnessWindowDays,
            nowMs,
            // #516: a blocked domain is never contacted. It is kept here without a date, so the
            // loop below records it as `blocked_domain` and it uses the slot it always used.
            probe: async (url) => (isDomainBlocked(url) ? null : probePage(url)),
          })
        : { kept: newArticles.slice(0, maxArticles * 2), stale: [], unreadable: 0, unprobed: 0 };
      for (const { item, pageDate } of pageGate.stale) {
        recordOutcome(
          item,
          "skipped_stale",
          `stale_article_date: page date ${pageDate.slice(0, 10)} outside ${freshnessWindowDays}d window (before assessment)`
        );
      }
      articlesSkipped += pageGate.stale.length;
      articlesSkippedStale += pageGate.stale.length;
      runCounts.stale += pageGate.stale.length;
      runCounts.staleBeforeAssessment += pageGate.stale.length; // #516
      runCounts.pageDateUnreadable = pageGate.unreadable;
      passFunnel.count("staleBeforeAssessment", pageGate.stale.map((entry) => entry.item)); // #516
      if (pageGate.stale.length > 0 || pageGate.unreadable > 0) {
        loggers.api.warn("[AutomatedIngestion] Page-date check before assessment", {
          stale: pageGate.stale.length,
          unreadable: pageGate.unreadable,
          unprobed: pageGate.unprobed,
        });
      }
      const fetchCandidates = pageGate.kept;
      for (const article of fetchCandidates) {
        // Check if domain is known to block scrapers
        if (isDomainBlocked(article.url)) {
          loggers.api.warn("[AutomatedIngestion] Skipping blocked domain:", {
            url: article.url.substring(0, 100),
            source: article.source,
          });
          failedFetches.push({ url: article.url, reason: "blocked_domain" });
          recordOutcome(article, "extraction_failed", "blocked_domain"); // #132
          continue;
        }

        // Check if article already has content (from Tavily Search)
        const tavilyContent = (article as TavilySearchResult).content;

        // Cost reduction: when the Tavily Search result already carries a
        // content snippet at/above the sufficiency threshold (> 100 chars — the
        // SAME bar reused across the extraction chain, see fetchArticleContent),
        // reuse that snippet and SKIP the per-article Tavily Extract call below.
        // Tavily Extract is only invoked in the `else` fallback (when the
        // snippet is missing or below threshold), preserving the original
        // Tavily Extract → Jina → Basic HTML fallback chain and downstream
        // quality gates unchanged.
        if (tavilyContent && tavilyContent.length > 100) {
          // Use Tavily's pre-fetched content from search results
          extractionStats.usedTavilySearchContent++;
          const entry: SearchResultWithContent = {
            url: article.url,
            title: article.title,
            description: article.description,
            source: article.source,
            publishedDate: article.publishedDate,
            content: tavilyContent,
            discoveredVia: discoveredViaOf(article), // #132
          };
          articlesWithContent.push(entry);
          // #476: a teaser snippet gets the extractor's full text before assessment.
          // #476: short OR truncated/boilerplate snippets, not the length check alone.
          if (needsFullText(tavilyContent)) teaserEntries.push(entry);
        } else {
          // Fallback: fetch content using extraction chain (Tavily Extract → Jina Reader → Basic HTML)
          // Individual failures are gracefully handled and logged, never blocking the batch
          try {
            const content = await this.fetchArticleContent(
              article.url,
              extractionStats,
              billingFailures
            );
            if (content) {
              const entry: SearchResultWithContent = {
                url: article.url,
                title: article.title,
                description: article.description,
                source: article.source,
                publishedDate: article.publishedDate,
                content,
                discoveredVia: discoveredViaOf(article), // #132
              };
              articlesWithContent.push(entry);
              // #555: a degraded fetched body (nav menu, teaser, boilerplate) gets
              // one more fetch through the teaser queue, under the same per-run cap.
              if (isDegradedBody(content)) teaserEntries.push(entry);
            } else {
              // Content extraction returned null - all methods failed gracefully
              failedFetches.push({ url: article.url, reason: "all_extraction_methods_failed" });
              recordOutcome(article, "extraction_failed", "all_extraction_methods_failed"); // #132
            }
          } catch (error) {
            // This catch should rarely be hit since fetchArticleContent handles errors gracefully
            const errorMsg = error instanceof Error ? error.message : "Unknown error";
            loggers.api.warn("[AutomatedIngestion] Unexpected error during content fetch (not blocking batch)", {
              url: article.url.substring(0, 100),
              error: errorMsg,
            });

            // #125: kept as defense in depth (this catch is reached only if
            // fetchArticleContent itself throws unexpectedly); the real fix
            // lives in fetchArticleContent's own Tavily Extract / Jina
            // catches above, which now actually observe the provider error.
            this.autoBlockDomainIfNeeded(article.url, errorMsg, error); // #367

            // #552: the reason reaches error_log (jsonb); a plain substring can leave a lone surrogate.
            failedFetches.push({ url: article.url, reason: cutWithoutLoneSurrogate(errorMsg, 100) });
            recordOutcome(article, "extraction_failed", errorMsg); // #132
            // Continue to next article - don't let one failure stop the batch
          }
        }
      }

      // #476: bounded teaser expansion; over budget keeps the snippet.
      const teaserResult = await this.expandTeasers(teaserEntries, startTime, unexpandedUrls, attemptedUrls); // #555
      extractionStats.teaserExpanded = teaserResult.expanded;
      extractionStats.teaserFallback = teaserResult.fallback; // #476: recorded, never dropped
      teaserExpandedCount = extractionStats.teaserExpanded; // #476: persisted in `finally`
      teaserFallbackCount = extractionStats.teaserFallback;
      runCounts.teaserExpanded = extractionStats.teaserExpanded; // #538: on the Run summary line
      runCounts.teaserFallback = extractionStats.teaserFallback; // #538
      runCounts.teaserSkipped = teaserResult.skipped; // #560: flagged, cut by the cap or time budget

      // #172: fetch-stage counts for the run summary.
      runCounts.fetched = articlesWithContent.length;
      runCounts.fetchFailed = failedFetches.length;
      runCounts.blockedDomain = failedFetches.filter((f) => f.reason === "blocked_domain").length;

      // #367: failed fetches reach result.errors, so the cron route counts them.
      fetchFailureSummary = summarizeFailedFetches(failedFetches, fetchCandidates.length);

      // Log failed fetches for monitoring
      if (failedFetches.length > 0) {
        loggers.api.warn("[AutomatedIngestion] Failed to fetch some articles", {
          count: failedFetches.length,
          samples: failedFetches.slice(0, 3),
        });
      }

      // Log extraction statistics
      loggers.api.info("[AutomatedIngestion] Prepared content for articles", {
        count: articlesWithContent.length,
        extractionStats: {
          tavilySearchContent: extractionStats.usedTavilySearchContent,
          tavilyExtract: extractionStats.tavilySuccess,
          jinaReader: extractionStats.jinaSuccess,
          basicHtml: extractionStats.basicSuccess,
          allFailed: extractionStats.allFailed,
          teaserExpanded: extractionStats.teaserExpanded, // #476
          teaserFallback: extractionStats.teaserFallback, // #476
        },
      });

      if (articlesWithContent.length === 0) {
        loggers.api.warn("[AutomatedIngestion] Could not fetch content for any articles");
        const result: IngestionResult = {
          runId,
          status: "completed",
          articlesDiscovered,
          articlesPassedQuality: 0,
          articlesIngested: 0,
          articlesSkipped: articlesSkipped + newArticles.length - pageGate.stale.length, // #516: stale pages already counted
          articlesSkippedSemantic,
          articlesSkippedStale,
          candidateOutcomes,
          rankingChanges: 0,
          estimatedCostUsd: 0,
          errors: ["Could not fetch content for any discovered articles"],
          ingestedArticleIds: [],
          durationMs: Date.now() - startTime,
        };

        // #124: persistence happens once, in the `finally` block below.
        return (pipelineResult = result);
      }

      // Step 5: Quality assessment (can be skipped for testing)
      let passingArticles: SearchResultWithContent[];

      if (options?.skipQualityCheck) {
        // Skip LLM quality check - accept all articles (for testing)
        loggers.api.info("[AutomatedIngestion] Skipping quality assessment (skipQualityCheck=true)");
        passingArticles = articlesWithContent;
        articlesPassedQuality = articlesWithContent.length;
        runCounts.passedQuality = articlesPassedQuality; // #172
      } else {
        // Convert to ArticleToAssess format for quality service
        const articlesToAssess: ArticleToAssess[] = articlesWithContent.map((a) => ({
          title: a.title,
          content: a.content,
          source: a.source,
          url: a.url,
          publishedAt: a.publishedDate ? new Date(a.publishedDate) : undefined,
        }));

        // #538: record what each assessed candidate was scored on; a teaser is
        // expanded only when expandTeasers replaced its content (cleared from unexpandedUrls).
        const teaserUrls = new Set(teaserEntries.map((entry) => entry.url));
        for (const a of articlesWithContent) {
          const expanded = teaserUrls.has(a.url) && !unexpandedUrls.has(a.url);
          assessedContentByUrl.set(a.url, {
            contentChars: a.content.length,
            expanded,
            // #555: skipped (never flagged or over budget) vs attempted and failed.
            expansion: !teaserUrls.has(a.url)
              ? "not_flagged"
              : expanded
                ? "expanded"
                : attemptedUrls.has(a.url)
                  ? "failed"
                  : "not_attempted",
          });
        }

        loggers.api.info("[AutomatedIngestion] Assessing article quality...", {
          articleCount: articlesToAssess.length,
        });
        const qualityResults: QualityAssessment[] = await this.articleQualityService.batchAssess(
          articlesToAssess
        );

        // Sum up quality assessment costs
        estimatedCostUsd += qualityResults.reduce((sum, r) => sum + r.estimatedCost, 0);

        // Filter to passing articles
        passingArticles = articlesWithContent.filter((_, index) => {
          return qualityResults[index]?.shouldIngest === true;
        });
        articlesPassedQuality = passingArticles.length;

        // #132: record which candidate died where, not just how many.
        articlesWithContent.forEach((assessed, index) => {
          if (qualityResults[index]?.shouldIngest === true) return;
          // #167: an LLM call that failed is not a quality verdict; a credits error fails the run.
          const assessmentError = qualityResults[index]?.error;
          if (assessmentError) {
            // #367: OpenRouter's own 401/403 (errorStatus) fails the run like a 402.
            billingFailures.note("openrouter", assessmentError, qualityResults[index]?.errorStatus);
            recordOutcome(assessed, "assessment_failed", assessmentError);
            return;
          }
          // #179: keep the scores the verdict was made from (record-only).
          const verdict = qualityResults[index];
          recordOutcome(
            assessed,
            // #476: a fetch-failed rejection gets its own outcome so the 30-day lookback ignores it.
            unexpandedUrls.has(assessed.url) ? "quality_rejected_unexpanded" : "quality_rejected",
            verdict?.reasoning ?? "no quality assessment returned",
            verdict
              ? {
                  averageScore:
                    (verdict.qualityScore + verdict.relevanceScore + verdict.credibilityScore) / 3,
                  relevanceScore: verdict.relevanceScore,
                }
              : undefined
          );
        });

        // #172: when no candidate got a quality verdict, the run did not find a quiet day; it
        // could not assess anything. The error makes the run `failed` and the route answer 500.
        const assessmentErrors = qualityResults.map((r) => r?.error).filter(Boolean);
        // #172: assessment-stage counts for the run summary, set before the fail-closed check.
        runCounts.assessed = articlesWithContent.length;
        runCounts.assessmentFailed = assessmentErrors.length;
        runCounts.passedQuality = articlesPassedQuality;
        const rejectedArticles = articlesWithContent.filter(
          (_, index) => qualityResults[index]?.shouldIngest !== true && !qualityResults[index]?.error
        );
        runCounts.rejected = rejectedArticles.length;
        passFunnel.count("assessed", articlesWithContent); // #516
        // #516: canary for the skip above; a URL the memory holds must never reach the assessor.
        runCounts.previouslyRejectedReassessed = articlesWithContent.filter((a) => memoryHitOf(a) !== null).length;
        passFunnel.count("rejected", rejectedArticles); // #516
        // #172: counts-only reasons for `rejected` and `assessmentFailed`; reads, never decides.
        Object.assign(
          runCounts,
          classifyAssessments(articlesWithContent.map((_, index) => qualityResults[index]))
        );
        if (articlesWithContent.length > 0 && assessmentErrors.length === articlesWithContent.length) {
          errors.push(
            `Quality assessment failed for all ${articlesWithContent.length} candidates: ${assessmentErrors[0]}`
          );
        }

        loggers.api.info("[AutomatedIngestion] Quality assessment complete", {
          passed: articlesPassedQuality,
          rejected: articlesWithContent.length - articlesPassedQuality,
        });
      }

      passFunnel.count("passed", passingArticles); // #516: both branches, as runCounts.passedQuality

      // Limit to maxArticles
      const articlesToIngest = passingArticles.slice(0, maxArticles);

      // Step 5: Ingest each passing article
      loggers.api.info("[AutomatedIngestion] Ingesting articles", {
        count: articlesToIngest.length,
        dryRun: isDryRun,
      });

      for (const article of articlesToIngest) {
        try {
          // Determine the search source used for this run. Reflects the
          // provider that actually produced results (post-fallback), so a
          // Tavily->Brave failover records "brave_search" correctly.
          const searchSource = feedUrls.has(article.url)
            ? "vendor_feed" // #516
            : usedProvider === "tavily"
              ? "tavily"
              : "brave_search";

          const ingestionResult = await this.articleIngestionService.ingestArticle({
            type: "url",
            input: article.url,
            dryRun: isDryRun,
            metadata: {
              publishedDate: article.publishedDate || undefined,
              isAutoIngested: true,
              ingestionRunId: runId,
              discoverySource: searchSource,
              // #132: the insert path resolves the effective published date
              // from the LLM-extracted date, this provider date, and — for a
              // recency-pass candidate only — this discovery time.
              discoveredVia: article.discoveredVia,
              discoveredAt: new Date(nowMs).toISOString(),
              // #132: the resolver must judge staleness against the SAME
              // window the gate used, or an operator-widened run (--days=30)
              // admits a candidate the resolver then rejects at 14 days.
              windowDays: freshnessWindowDays,
            },
          });

          // #187: count an article none of whose tool mentions reached the catalogue; the catalogue
          // lookup has already logged a failed read at warn level.
          const toolMapping = (ingestionResult as { toolMapping?: ToolMappingReport }).toolMapping;
          noteToolMapping(runCounts, toolMapping);
          if (!toolMapping || toolMapping.articleUnmapped) {
            loggers.api.warn("[AutomatedIngestion] Article tool mentions unmapped", {
              url: article.url,
              unmappedNames: toolMapping?.unmappedNames ?? [],
              catalogueError: toolMapping?.catalogueError ?? null,
            });
          }

          if (isDryRun) {
            // In dry run, we get a DryRunResult
            const dryResult = ingestionResult as {
              predictedChanges?: { rankChange?: number }[];
            };
            rankingChanges += dryResult.predictedChanges?.length ?? 0;
          } else {
            // In full ingestion, we get an IngestedArticle: a saved Article
            // augmented with rankingChangesApplied (count of ranking changes
            // actually written to the tools table for this article).
            const fullResult = ingestionResult as {
              id: string;
              slug?: string;
              rankingChangesApplied?: number;
              // #132: attached non-enumerably by ArticleDatabaseService so the
              // run row can record which date signal actually won.
              publishedDate?: Date | string | null;
              publishedDateSource?: PublishedDateSource;
            };
            if (fullResult.id) {
              ingestedArticleIds.push(fullResult.id);
              articlesIngested++;
              runCounts.added++; // #172
              // #530: production keeps only the WARN Run summary, so name the inserted article there.
              noteAddedArticle(runCounts, {
                id: fullResult.id,
                slug: fullResult.slug ?? null,
                publishedDate: fullResult.publishedDate
                  ? new Date(fullResult.publishedDate).toISOString()
                  : null,
                dateSource: fullResult.publishedDateSource ?? null,
                domain: domainOf(article.url),
              });
              recordOutcome(article, "ingested", undefined, {
                effectiveDate: fullResult.publishedDate
                  ? new Date(fullResult.publishedDate).toISOString()
                  : undefined,
                publishedDateSource: fullResult.publishedDateSource,
              }); // #132
              // Record the ACTUAL ranking changes applied, not 0. This fixes the
              // long-standing rankingChanges=0 telemetry defect on live runs.
              rankingChanges += fullResult.rankingChangesApplied ?? 0;
            }
          }

          // Add ingestion cost estimate (~$0.003 per article for AI analysis)
          estimatedCostUsd += 0.003;
        } catch (error) {
          // #180: a summary that failed validation twice marks this candidate only; it is
          // not a run error, so it adds nothing to `errors` and the run still completes.
          if (error instanceof SummaryRejectedError) {
            loggers.api.warn("[AutomatedIngestion] Summary rejected", {
              url: article.url,
              reason: error.reason,
            });
            recordOutcome(article, "summary_rejected", error.reason);
            continue;
          }
          // #476: the insert path found a row with this source URL (raw or canonical).
          // Matched by class only: every other insert error falls through unchanged.
          if (error instanceof DuplicateSourceUrlError) {
            loggers.api.warn("[AutomatedIngestion] Duplicate source URL at insert, skipped", {
              existingArticleId: error.existingArticleId,
            });
            articlesSkipped++;
            runCounts.urlDuplicates++;
            recordOutcome(article, "skipped_duplicate", "source URL already ingested (insert check)");
            continue;
          }
          // #477: the re-extracted body is empty or boilerplate. A candidate-level
          // extraction failure, not a run error; nothing was inserted.
          // #536: the article's own date refuted or failed to confirm the search date.
          // Nothing was inserted. A stale article date counts as stale, as at the gate.
          if (error instanceof PublishedDateRejectedError) {
            loggers.api.warn("[AutomatedIngestion] Published date rejected", {
              url: article.url,
              reason: error.reason,
              articleDate: error.articleDate,
            });
            articlesSkipped++;
            if (error.reason === "stale_article_date") {
              articlesSkippedStale++;
              runCounts.stale++;
              runCounts.staleAtInsert++; // #516
              passFunnel.count("staleAtInsert", [article]); // #516
              // ar-Tij@1215: this reason carries "stale_article_date", the key collectRejectedUrls remembers.
              recordOutcome(article, "skipped_stale", error.message);
            } else {
              runCounts.unverifiedSearchDate++;
              recordOutcome(article, "skipped_unverified_date", error.message);
            }
            continue;
          }
          if (error instanceof ArticleBodyRejectedError) {
            loggers.api.warn("[AutomatedIngestion] Article body rejected", {
              url: article.url,
              reason: error.reason,
            });
            runCounts.fetchFailed++;
            recordOutcome(article, "extraction_failed", error.message);
            continue;
          }
          const errorMsg = `Failed to ingest ${article.url}: ${error instanceof Error ? error.message : "Unknown error"}`;
          loggers.api.error("[AutomatedIngestion] " + errorMsg);
          errors.push(errorMsg);
          runCounts.ingestFailed++; // #172
          // #167: article analysis runs on OpenRouter; its credits error fails the run.
          // #367: a provider 401/403 (typed, in the error's chain) fails the run too.
          billingFailures.note(
            /openrouter/i.test(errorMsg) ? "openrouter" : "article_ingestion",
            errorMsg,
            providerApiStatusOf(error)
          );
          // #132: an insert failure is the case the run row could not express.
          recordOutcome(
            article,
            "ingest_failed",
            error instanceof Error ? error.message : "Unknown error"
          );
          // Continue with next article even if one fails
        }
      }

      // #124: checkpoint the counters accrued by the ingest loop above,
      // immediately and before any later stage runs. Run 483bd3e8
      // (2026-08-29) inserted 9 article rows under its ingestion_run_id but
      // its own run row was never updated — status stuck 'running',
      // completedAt null, every counter still 0 from createRun(). If the
      // process dies (or the finalize write in `finally` below fails)
      // anywhere after this point, the row still reflects the real
      // ingestion counts instead of those create-time zeros. Deliberately
      // omits `status`/completedAt: this is a checkpoint, not a completion —
      // see finalizeRun() and updateRun(), which only touch fields that are
      // actually present in `updates`.
      if (!isDryRun) {
        await this.finalizeRun(runId, {
          articlesDiscovered,
          articlesPassedQuality,
          articlesIngested,
          articlesSkipped,
          articlesSkippedSemantic,
          articlesSkippedStale,
          candidateOutcomes,
          rankingChanges,
          estimatedCostUsd,
          ingestedArticleIds,
        });
      }

      // If dry run, count all passed articles as "ingested" for reporting
      if (isDryRun) {
        articlesIngested = articlesToIngest.length;
      }

      // Determine final status
      const hasErrors = errors.length > 0;
      const hasIngested = articlesIngested > 0;
      let status: "completed" | "failed" | "partial";

      if (!hasErrors && hasIngested) {
        status = "completed";
      } else if (hasErrors && hasIngested) {
        status = "partial";
      } else if (hasErrors && !hasIngested) {
        status = "failed";
      } else {
        status = "completed";
      }

      const result: IngestionResult = {
        runId,
        status,
        articlesDiscovered,
        articlesPassedQuality,
        articlesIngested,
        articlesSkipped,
        articlesSkippedSemantic,
        articlesSkippedStale,
        candidateOutcomes,
        rankingChanges,
        estimatedCostUsd,
        errors,
        ingestedArticleIds,
        durationMs: Date.now() - startTime,
      };

      // #124: persistence happens once, in the `finally` block below — no
      // direct updateRun call here anymore. See finalizeRun().
      loggers.api.info("[AutomatedIngestion] Daily discovery completed", {
        articlesIngested,
        articlesSkipped,
        articlesSkippedSemantic,
        articlesSkippedStale,
        errors: errors.length,
        durationMs: result.durationMs,
      });

      return (pipelineResult = result);
    } catch (error) {
      const errorMsg = `Pipeline error: ${error instanceof Error ? error.message : "Unknown error"}`;
      loggers.api.error("[AutomatedIngestion] " + errorMsg);
      errors.push(errorMsg);

      const result: IngestionResult = {
        runId,
        status: "failed",
        articlesDiscovered,
        articlesPassedQuality,
        articlesIngested,
        articlesSkipped,
        articlesSkippedSemantic,
        articlesSkippedStale,
        candidateOutcomes,
        rankingChanges,
        estimatedCostUsd,
        errors,
        ingestedArticleIds,
        durationMs: Date.now() - startTime,
      };

      // #124: persistence happens once, in the `finally` block below.
      return (pipelineResult = result);
    } finally {
      // #124: single finalization path. Every return above — every early-exit
      // branch, the success path, and the catch block just above — funnels
      // through here exactly once, so the run row can never be abandoned in
      // its create-time state (status='running', every counter 0) as long as
      // this function ran long enough to build a result. This is what was
      // missing for run 483bd3e8 (2026-08-29): 9 articles were inserted, but
      // the one and only updateRun() call — at the old end of the success
      // path — failed and was silently swallowed, and nothing else ever
      // touched the row again.
      //
      // One gap remains, not addressed here:
      // 1. A hard process kill (SIGKILL, or a platform-level function
      //    termination) that stops execution before this block starts
      //    running at all — no JS code runs after that, `finally` included.
      //    The checkpoint write right after the ingest loop above narrows
      //    that remaining window as far as is possible without such a kill
      //    being unstoppable by definition.
      //
      // #128 defended what used to be gap 2 here: runDailyDiscovery's
      // Promise.race(executeDailyDiscovery(...), timeout) still does not
      // cancel the losing side, so if the timeout wins, its handler writes
      // status='failed' while this executeDailyDiscovery call keeps running
      // in the background and can still reach this finalize write afterward.
      // That write no longer overwrites the status='failed' row, though:
      // updateRun() now guards any write that carries a terminal status with
      // `WHERE status = 'running'`, so the losing write's terminal fields
      // (status, completedAt) are silently dropped — see updateRun's doc
      // comment. Its counter fields still would have applied if this call had
      // reached the earlier checkpoint write; that is unchanged and
      // intentional (see updateRun).
      //
      // #167: a provider billing error fails the run, whatever else happened. No
      // candidate can succeed until the account is topped up, so a `completed`
      // zero-yield row would hide the cause. The reasons lead error_log so the run
      // row, the cron response and the gap detector all name the provider. Applied
      // here, the one exit every branch shares, so no early return can skip it.
      // #367: the fetch-failure line is appended after every branch chose its
      // status, so it raises the error count without changing the status.
      if (pipelineResult && fetchFailureSummary) {
        pipelineResult.errors.push(fetchFailureSummary);
      }
      // #596: likewise one search provider's failure when another answered.
      if (pipelineResult && searchFallbackLine) {
        pipelineResult.errors.push(searchFallbackLine);
      }
      // #516: a search outage fails the run whatever the feeds added: no alert reads `partial`, and the
      // run row stores it as `completed`.
      if (pipelineResult && searchFailure) {
        pipelineResult.status = "failed";
        pipelineResult.errors.unshift(searchFailure);
      }
      // #367: billingFailures also holds provider auth (401/403) reasons; same fail path.
      const billingReasons = billingFailures.reasons();
      if (pipelineResult && billingReasons.length > 0) {
        pipelineResult.status = "failed";
        pipelineResult.errors.unshift(...billingReasons);
      }
      // #476: persist the two run-level counts with the row, not only in the log.
      if (pipelineResult) {
        // #516: undefined when no pass reported or counting failed; never throws.
        const passes = passFunnel.snapshot();
        pipelineResult.persistedRunCounts = {
          teaserExpanded: teaserExpandedCount,
          teaserFallback: teaserFallbackCount, // #476
          teaserSkipped: runCounts.teaserSkipped, // #560: the `not_attempted` count
          previouslyRejected: runCounts.previouslyRejected,
          // #476: only when a pass reported, so a run with none keeps the pre-#476 shape.
          ...(Object.keys(discoveryPassCounts).length > 0
            ? { discoveryPasses: { ...discoveryPassCounts } }
            : {}),
          ...(passes ? { passes } : {}), // #516
          ...(runCounts.feeds ? { feeds: runCounts.feeds } : {}), // #516
          intake: pickIntakeCounts(runCounts), // #516
        };
      }
      if (!isDryRun && runId && !runId.startsWith("dry-run") && pipelineResult) {
        // #124: restore error-reporting parity with the pre-fix success
        // path, which appended "Status update failed: …" to the returned
        // result when its one persistence write failed. finalizeRun's
        // return value tells us the same thing here; mutating
        // pipelineResult.errors reaches the caller because `return (pipelineResult
        // = result)` above already handed back this same object by
        // reference — the promise has not settled yet while `finally` runs.
        const persisted = await this.finalizeRun(runId, pipelineResult);
        if (!persisted) {
          pipelineResult.errors.push(
            `Run row persistence failed after retry (runId=${runId}); ingestion result above is accurate, but the automated_ingestion_runs row was not updated to reflect it.`
          );
        }
      }
    }
  }

  /**
   * Why: #516 — a fault while choosing feed items must leave the run as it is without feeds.
   * What: Merges the feed items into the search results (selectFeedCandidates), reports the `feed`
   * pass (null when no feed answered) and sets `runCounts.feeds`. On an error it warns and returns
   * the search results alone. With no feed read it reports nothing.
   * Test: `tests/unit/feed-pipeline-516.test.ts`.
   */
  private addFeedCandidates(
    fetched: FeedFetch,
    searchResults: SearchResult[],
    toolNames: readonly string[],
    searchKeeps: (result: SearchResult) => boolean,
    runCounts: IngestionRunCounts,
    onPass: DiscoveryPassListener
  ): { merged: SearchResult[]; entered: SearchResult[] } {
    const feedReports = Object.values(fetched.reports);
    if (feedReports.length === 0) return { merged: searchResults, entered: [] };
    runCounts.feeds = fetched.reports;
    try {
      const { scoped, entered, merged } = selectFeedCandidates(fetched, searchResults, toolNames, searchKeeps);
      const answered = feedReports.some((report) => report.status === "ok");
      onPass("feed", answered ? scoped.length : null, { results: scoped });
      return { merged, entered };
    } catch (error) {
      loggers.api.warn("[AutomatedIngestion] Feed items skipped", {
        error: error instanceof Error ? error.name : typeof error, // the class only: a message could quote a URL
      });
      onPass("feed", null);
      return { merged: searchResults, entered: [] };
    }
  }

  /**
   * Discover articles with resilient, ordered provider fallback.
   *
   * Why: Previously the pipeline picked a provider by KEY PRESENCE and a single
   * runtime failure from the primary (e.g. Tavily HTTP 402 billing-suspended)
   * failed the ENTIRE run even though a healthy Brave key was configured. This
   * fails over to the next configured provider on a provider-level runtime error
   * so a single provider outage no longer takes down ingestion.
   *
   * What: Tries providers in order [Tavily, Brave] (only those configured). On a
   * thrown error from one provider it logs a clear warning and tries the next.
   * Returns the first provider's results plus which provider produced them. If
   * every configured provider throws, it throws an aggregated error and the run
   * fails (same terminal behavior as before, but only after exhausting fallbacks).
   *
   * Test: Mock Tavily.searchAINews to throw "Tavily API error: 402 ..." and Brave
   * to return one result; assert the returned provider is "brave" and results
   * length is 1. With both throwing, assert this rejects with an aggregated error.
   *
   * @param options - Daily discovery options (days lookback is passed to Tavily)
   * @returns Results and the provider that produced them
   */
  private async discoverArticles(
    options: DailyDiscoveryOptions | undefined,
    billingFailures?: ProviderBillingFailures,
    onPass?: DiscoveryPassListener, // #476
    onProviderFailure?: ProviderFailureListener // #596
  ): Promise<{ results: SearchResult[]; provider: SearchProvider }> {
    // Ordered list of configured providers. Tavily is primary when healthy;
    // Brave is the fallback. Order is preserved; only configured providers run.
    const providers: Array<{
      name: SearchProvider;
      run: () => Promise<SearchResult[]>;
    }> = [];

    if (this.tavilySearchService.isConfigured()) {
      providers.push({
        name: "tavily",
        run: () =>
          this.tavilySearchService.searchAINews({
            // 15 covers typical daily AI-news volume while trimming ~25% of
            // result-page cost vs the prior 20; supplementary queries add more
            // candidates downstream, so coverage is not materially reduced.
            maxResults: 15,
            // Cost reduction: "basic" depth (1 Tavily credit) instead of
            // "advanced" (2 credits). The pipeline only consumes title/url/
            // description/content fields and re-extracts full content later via
            // Tavily Extract/Jina, so advanced-depth extraction was redundant.
            // Scoped here (not at the service default) so other searchAINews
            // callers keep advanced depth.
            searchDepth: "basic",
            topic: "news",
            // Freshness gate: stale source dates must not count as healthy yield — Aug 2026 outage
            // The cron entry point (app/api/cron/daily-news/route.ts) calls
            // runDailyDiscovery() with no arguments, so `days` was undefined on
            // every production run and executeSearch() omitted the key entirely
            // (tavily-search.service.ts:184) — discovery was relevance-ranked
            // with no date bound at all. Defaulting to the freshness window
            // stops us requesting candidates the gate would only reject.
            // An explicit caller-supplied `days` (scripts/trigger-ingestion.ts
            // --days) still wins, so backfills can widen the window.
            days: options?.days ?? FRESHNESS_WINDOW_DAYS,
            // #125: add an explicit same-day recency pass ahead of the
            // days-bounded pass above — see the comment in
            // TavilySearchService.searchAINews. This is what actually makes
            // same-day content reachable; sortByFreshness (this file) then
            // makes sure it isn't crowded out by the caps below.
            includeRecentPass: true,
            // #476: restrict discovery to tech news and tool vendor domains.
            includeDomains: [...NEWS_INCLUDE_DOMAINS],
            // #476: supplementary pass searches vendor first-party sites with a
            // broad release query instead of a second rotated tool chain.
            vendorSupplementaryPass: true,
            onPass, // #476: one count line per pass
          }),
      });
    }

    if (this.braveSearchService.isAvailable()) {
      providers.push({
        name: "brave",
        // #476: the Brave fallback reports its own count line when it runs.
        run: () => countedPass("brave", onPass, () => this.braveSearchService.searchAINews("pd")),
      });
    }

    // Distinguish a zero-provider misconfiguration from an all-providers-failed
    // runtime error: if nothing is configured, fail fast with an actionable
    // message instead of falling through to the aggregated runtime error below.
    if (providers.length === 0) {
      throw new Error(
        "No search providers are configured (set TAVILY_API_KEY or BRAVE_API_KEY)"
      );
    }

    const failures: string[] = [];

    for (const provider of providers) {
      try {
        loggers.api.info("[AutomatedIngestion] Searching for AI news articles...", {
          searchEngine: provider.name,
        });
        const results = await provider.run();
        return { results, provider: provider.name };
      } catch (error) {
        // #596: this text reaches error_log, the cron response and the alert webhook.
        const message = safeProviderErrorText(error instanceof Error ? error.message : "Unknown error");
        failures.push(`${provider.name}: ${message}`);
        onProviderFailure?.(provider.name, message, providerApiStatusOf(error) ?? null); // #596
        // #167: a billing error still fails the run even when the fallback answers.
        // #367: so does the provider's own 401/403 (a rejected API key).
        billingFailures?.note(provider.name, message, providerApiStatusOf(error));
        // Clear, actionable warning so ops can see WHY we failed over.
        loggers.api.warn(
          `[AutomatedIngestion] ${provider.name} search failed (${message}), falling back to next provider`,
          { provider: provider.name, error: message }
        );
        // Continue to the next configured provider.
      }
    }

    // Every configured provider threw - fail the run with an aggregated error.
    throw new Error(
      `${ALL_SEARCH_FAILED_PREFIX}: ${failures.join(" | ") || "no providers configured"}`
    );
  }

  /**
   * Normalize a title for similarity comparison
   * - Lowercase
   * - Remove punctuation
   * - Remove common stop words
   * - Trim and normalize whitespace
   * - Extract key entities (companies, products)
   */
  private normalizeTitle(title: string): string {
    const stopWords = new Set([
      "the", "a", "an", "in", "on", "at", "to", "for", "of", "with", "by",
      "is", "are", "was", "were", "be", "been", "being", "has", "have", "had",
      "do", "does", "did", "will", "would", "should", "could", "may", "might",
      "and", "or", "but", "if", "then", "than", "as", "from", "into", "about",
    ]);

    return title
      .toLowerCase()
      .replace(/[^\w\s]/g, '') // Remove punctuation
      .split(/\s+/)
      .filter(word => word.length > 2 && !stopWords.has(word)) // Remove short words and stop words
      .join(' ')
      .trim();
  }

  /**
   * Extract key semantic features from title (companies, products, topics)
   * These are weighted more heavily in similarity calculation
   */
  private extractKeyFeatures(title: string): Set<string> {
    const normalized = this.normalizeTitle(title);
    const words = normalized.split(' ');

    // Known entities that should be weighted heavily
    const keyEntities = new Set([
      'openai', 'anthropic', 'google', 'microsoft', 'apple', 'amazon', 'meta',
      'claude', 'chatgpt', 'gemini', 'copilot', 'xcode', 'cursor', 'devin',
      'github', 'agent', 'coding', 'assistant', 'model', 'release', 'launch',
      'announces', 'unveils', 'funding', 'acquisition', 'partnership',
    ]);

    return new Set(words.filter(w => keyEntities.has(w)));
  }

  /**
   * Calculate weighted similarity between two titles
   * Returns 0 when word overlap is below SEMANTIC_DUPLICATE_MIN_WORD_OVERLAP.
   * Uses both standard Jaccard and key feature matching
   * Returns a value between 0 and 1, where 1 means identical
   */
  private calculateTitleSimilarity(title1: string, title2: string): number {
    const normalized1 = this.normalizeTitle(title1);
    const normalized2 = this.normalizeTitle(title2);

    if (!normalized1 || !normalized2) {
      return 0;
    }

    // #366 review: titles naming different subjects (JetBrains vs Xcode) are distinct stories.
    if (subjectsConflict(title1, title2)) {
      return 0;
    }

    // #366 review: a shared news verb ("adds", "gets") is not shared content.
    const words1 = new Set(normalized1.split(' ').filter((w) => !isNewsVerb(w)));
    const words2 = new Set(normalized2.split(' ').filter((w) => !isNewsVerb(w)));

    // Calculate standard Jaccard similarity
    const intersection = new Set([...words1].filter(w => words2.has(w)));
    const union = new Set([...words1, ...words2]);
    const jaccardSimilarity = union.size > 0 ? intersection.size / union.size : 0;

    // Entity overlap alone must never make two titles duplicates: "Claude Code X"
    // and "Claude Code Y" are different stories. Require real title-word overlap.
    if (jaccardSimilarity < SEMANTIC_DUPLICATE_MIN_WORD_OVERLAP) {
      return 0;
    }

    // #366 review: below near-identical, require two shared event terms, so a
    // subject plus one noun ("marketplace") no longer reaches the floor.
    if (
      jaccardSimilarity < SEMANTIC_DUPLICATE_NEAR_IDENTICAL_OVERLAP &&
      sharedEventTermCount(title1, title2) < 2
    ) {
      return 0;
    }

    // Extract key features (companies, products, topics)
    const features1 = this.extractKeyFeatures(title1);
    const features2 = this.extractKeyFeatures(title2);

    // If both titles have key features, check overlap
    if (features1.size > 0 && features2.size > 0) {
      const featureIntersection = new Set([...features1].filter(f => features2.has(f)));
      const featureUnion = new Set([...features1, ...features2]);
      const featureSimilarity = featureUnion.size > 0 ? featureIntersection.size / featureUnion.size : 0;

      // Weighted combination: 40% standard similarity + 60% feature similarity
      // Features matter more for detecting same story
      return jaccardSimilarity * 0.4 + featureSimilarity * 0.6;
    }

    // Fallback to standard Jaccard if no key features detected
    return jaccardSimilarity;
  }

  /**
   * Filter semantic duplicates using "first wins" approach
   * Removes articles with similar titles to already-ingested articles or earlier articles in the batch,
   * and (#366) articles reporting the same event as one of them — see isSameEvent()
   *
   * @param articles - Articles to check for duplicates
   * @param existingArticles - Recently published articles from DB (last 7 days)
   * @param runCounts - Receives `sameEventDuplicates`, the drops whose reason was "same event"
   * @returns Filtered list with semantic duplicates removed
   */
  private async filterSemanticDuplicates(
    articles: SearchResult[],
    existingArticles: DatedTitle[],
    runCounts: Pick<IngestionRunCounts, "sameEventDuplicates"> = emptyRunCounts()
  ): Promise<SearchResult[]> {
    const similarityThreshold = 0.35; // 35% weighted similarity triggers duplicate detection
    // Note: Uses weighted algorithm (40% word overlap + 60% key feature overlap)
    // Titles must also clear SEMANTIC_DUPLICATE_MIN_WORD_OVERLAP; entities alone never match.
    const uniqueArticles: SearchResult[] = [];

    loggers.api.info("[AutomatedIngestion] Starting semantic duplicate detection", {
      articleCount: articles.length,
      existingArticleCount: existingArticles.length,
      threshold: similarityThreshold,
    });

    // #366: a pair is a duplicate when the titles match (#319 score) OR the
    // articles report the same event (isSameEvent: date window + shared
    // subject + shared event terms). Returns the reason for the log line.
    const duplicateReason = (article: SearchResult, other: DatedTitle): string | null => {
      const similarity = this.calculateTitleSimilarity(article.title, other.title);
      if (similarity >= similarityThreshold) return `title similarity ${similarity.toFixed(2)}`;
      if (isSameEvent(article, other)) return SAME_EVENT_REASON;
      return null;
    };
    // #366: each drop counts toward exactly one reason; "same event" feeds the run summary.
    const countSameEvent = (reason: string): void => {
      if (reason === SAME_EVENT_REASON) runCounts.sameEventDuplicates++;
    };

    for (const article of articles) {
      let isDuplicate = false;

      // Check against existing DB articles
      for (const existing of existingArticles) {
        const reason = duplicateReason(article, existing);
        if (reason) {
          isDuplicate = true;
          countSameEvent(reason);
          loggers.api.info("[AutomatedIngestion] Semantic duplicate detected (vs DB)", {
            newTitle: article.title.substring(0, 80),
            existingTitle: existing.title.substring(0, 80),
            reason,
            url: article.url.substring(0, 100),
          });
          break;
        }
      }

      // Check against earlier articles in current batch (first wins)
      if (!isDuplicate) {
        for (const seen of uniqueArticles) {
          const reason = duplicateReason(article, seen);
          if (reason) {
            isDuplicate = true;
            countSameEvent(reason);
            loggers.api.info("[AutomatedIngestion] Semantic duplicate detected (within batch)", {
              newTitle: article.title.substring(0, 80),
              firstTitle: seen.title.substring(0, 80),
              reason,
              url: article.url.substring(0, 100),
            });
            break;
          }
        }
      }

      if (!isDuplicate) {
        uniqueArticles.push(article);
      }
    }

    const removedCount = articles.length - uniqueArticles.length;
    loggers.api.info("[AutomatedIngestion] Semantic duplicate detection complete", {
      originalCount: articles.length,
      uniqueCount: uniqueArticles.length,
      duplicatesRemoved: removedCount,
    });

    return uniqueArticles;
  }

  /**
   * Get recent article titles from the database for semantic duplicate detection
   * @param daysBack - Number of days to look back (default: 7)
   * @returns Array of article titles with their publish dates
   */
  async getRecentArticleTitles(daysBack: number = 7): Promise<DatedTitle[]> {
    const db = getDb();
    if (!db) {
      loggers.api.warn("[AutomatedIngestion] Database not available, no recent articles for comparison");
      return [];
    }

    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - daysBack);

      loggers.api.info("[AutomatedIngestion] Fetching recent article titles", {
        daysBack,
        cutoffDate: cutoffDate.toISOString(),
      });

      // Query articles published in the last N days
      const recentArticles = await db
        // #366: publishedDate feeds the same-event window in isSameEvent().
        .select({ title: articles.title, publishedDate: articles.publishedDate, createdAt: articles.createdAt })
        .from(articles)
        .where(articleDatedSince(cutoffDate)) // #590: keeps an undated article, by created_at
        .orderBy(newestArticleFirst);

      loggers.api.info("[AutomatedIngestion] Fetched recent articles", {
        count: recentArticles.length,
      });

      // #590: an undated article is placed in the same-event window by created_at.
      return recentArticles
        .filter((a) => a.title !== null)
        .map((a) => ({ title: a.title, publishedDate: a.publishedDate ?? a.createdAt }));
    } catch (error) {
      loggers.api.error("[AutomatedIngestion] Error fetching recent articles", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
      return [];
    }
  }

  /**
   * Check for duplicate URLs in the articles table
   * Returns a Set of URLs that already exist in the database
   */
  /**
   * Why: #476 — remember LLM rejections across runs from the persisted
   * candidate_outcomes, so no new table is needed.
   * What: Reads runs created within REJECTED_URL_LOOKBACK_DAYS and returns the URLs they
   * recorded as `quality_rejected` or stale at insert (#516: matched by URL identity, each
   * with its reason). Fails open: on any error or with no database it returns an empty memory
   * with `readFailed` set, and every candidate is assessed. The run summary reports the flag.
   * Test: `tests/unit/ingestion-rejected-url-memory-476.test.ts`,
   * `tests/unit/url-identity-pipeline-516.test.ts`.
   */
  async getRecentlyRejectedUrls(nowMs: number = Date.now()): Promise<RejectedUrlMemory> {
    const db = getDb();
    if (!db) return new RejectedUrlMemory([], true);
    try {
      const cutoff = new Date(nowMs - REJECTED_URL_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
      const runs = await db
        .select({
          createdAt: automatedIngestionRuns.createdAt,
          candidateOutcomes: automatedIngestionRuns.candidateOutcomes,
        })
        .from(automatedIngestionRuns)
        .where(gte(automatedIngestionRuns.createdAt, cutoff));
      return new RejectedUrlMemory(collectRejectedEntries(Array.isArray(runs) ? runs : [], nowMs));
    } catch (error) {
      loggers.api.warn("[AutomatedIngestion] Could not read prior rejections; assessing all", {
        error: error instanceof Error ? error.message : String(error),
      });
      return new RejectedUrlMemory([], true);
    }
  }

  /**
   * Why: #476 — the insert path stores `canonicalizeUrl(url)` and refuses a URL whose
   * raw OR canonical form has a row. This check compared the raw URL only, so a
   * trailing-slash URL of an ingested article (every techcrunch.com article) passed,
   * was scored by the LLM, and then failed the run at insert.
   * What: Queries with the insert path's own condition (`source_url` equals the raw URL,
   * or `lower(source_url)` equals its canonical form) and returns the INPUT URLs that
   * match, so callers keep testing `has(candidate.url)`. Fails open to an empty set,
   * as before; the insert check still refuses a duplicate.
   * #516: archived rows match too, on purpose, in both reads below: neither filters on
   * `status`. An article removed by an admin must not return through a later search, under
   * its own URL or (for REJECTED_URL_LOOKBACK_DAYS after ingestion) another spelling of it.
   * This check only reads; it never changes or revives a row.
   * Test: `checkDuplicates` cases in tests/unit/ingestion-dup-insert-476.test.ts and
   * tests/unit/check-duplicates-identity-516.test.ts.
   */
  async checkDuplicates(urls: string[]): Promise<Set<string>> {
    const db = getDb();
    if (!db) {
      console.warn("[AutomatedIngestion] Database not available, assuming no duplicates");
      return new Set();
    }

    try {
      console.log(`[AutomatedIngestion] Checking ${urls.length} URLs for duplicates`);

      // #476: same match as ArticlesCoreRepository.createArticle's duplicate check.
      const canonicalOf = new Map(urls.map((url) => [url, canonicalizeUrl(url)]));
      const existingArticles = await db
        .select({ sourceUrl: articles.sourceUrl })
        .from(articles)
        .where(
          or(
            inArray(articles.sourceUrl, urls),
            inArray(sql`lower(${articles.sourceUrl})`, [...new Set(canonicalOf.values())])
          )
        );

      const storedExact = new Set<string>();
      const storedLower = new Set<string>();
      for (const { sourceUrl } of existingArticles) {
        if (sourceUrl === null) continue;
        storedExact.add(sourceUrl);
        storedLower.add(sourceUrl.toLowerCase());
      }
      const existingUrls = new Set(
        urls.filter((url) => storedExact.has(url) || storedLower.has(canonicalOf.get(url) ?? ""))
      );

      // #516: the same article under another locale, tracking parameter or date path.
      // Compared by URL identity against recently stored rows; a failed read keeps the exact result.
      try {
        const recent = await db
          .select({ sourceUrl: articles.sourceUrl })
          .from(articles)
          .where(
            gte(articles.ingestedAt, new Date(Date.now() - REJECTED_URL_LOOKBACK_DAYS * 24 * 60 * 60 * 1000))
          );
        const stored = new UrlIdentityIndex(
          (Array.isArray(recent) ? recent : []).flatMap((row) => (row.sourceUrl ? [row.sourceUrl] : []))
        );
        for (const url of urls) if (stored.has(url)) existingUrls.add(url);
      } catch (error) {
        loggers.api.warn("[AutomatedIngestion] Could not read recent article URLs; exact duplicate check only", {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      console.log(`[AutomatedIngestion] Found ${existingUrls.size} existing URLs`);
      return existingUrls;
    } catch (error) {
      console.error("[AutomatedIngestion] Error checking duplicates:", error);
      // Return empty set on error - better to potentially re-ingest than skip everything
      return new Set();
    }
  }

  /**
   * Create a new ingestion run record. Returns the run ID.
   *
   * Why: #134 — the production cron returned HTTP 200 on 2026-09-05 and
   * 2026-09-06 while logging `column "articles_skipped_stale" of relation
   * "automated_ingestion_runs" does not exist`, and no row was written to
   * automated_ingestion_runs at all. #133 added articles_skipped_stale and
   * candidate_outcomes to the Drizzle schema; migration 0013, which adds them
   * to the database, is applied by hand and had not been run. updateRun()
   * already survives that skew (see isUndefinedNewRunColumnError), but
   * createRun runs first, so every run died before its row existed and the
   * pipeline had nothing to finalize.
   *
   * Leaving the two columns out of `.values()` does not keep them out of the
   * statement. Drizzle's insert builder names EVERY column of the table and
   * passes `default` for the ones the caller omitted, and a bare `.returning()`
   * lists every column a second time — so both halves referenced columns the
   * database did not have:
   *
   *     insert into "automated_ingestion_runs"
   *       (..., "articles_skipped_stale", ..., "candidate_outcomes", ...)
   *     values (..., default, ..., default, ...)
   *     returning ..., "articles_skipped_stale", ..., "candidate_outcomes", ...
   *
   * What: Seeds the row through an explicit column list — the columns the
   * deployed database is known to have — and returns only `id`, the sole field
   * the caller uses. Every bound value is what the Drizzle builder already sent
   * for that column (an ISO timestamp, `[]` for the two jsonb lists, `"0"` for
   * the decimal), so the row this writes is identical to the pre-#134 row. If
   * the insert still hits an undefined column, one retry writes only run_type,
   * status and started_at and lets the database's own defaults fill the rest;
   * any other error propagates untouched.
   *
   * Test: automated-ingestion.create-run.test.ts.
   */
  async createRun(runType: IngestionRunType): Promise<string> {
    const db = getDb();
    if (!db) {
      throw new Error("Database not available - cannot create ingestion run");
    }

    console.log(`[AutomatedIngestion] Creating run record with type: ${runType}`);

    const startedAt = new Date().toISOString();

    // #134: name the insert's columns explicitly so a schema column the deployed
    // database has not been migrated to yet cannot reach the statement.
    const seedRun = () =>
      db.execute(sql`
        insert into "automated_ingestion_runs"
          ("run_type", "status", "articles_discovered", "articles_passed_quality",
           "articles_ingested", "articles_skipped", "articles_skipped_semantic",
           "ranking_changes", "started_at", "error_log", "ingested_article_ids",
           "estimated_cost_usd")
        values (${runType}, 'running', 0, 0, 0, 0, 0, 0, ${startedAt}, ${"[]"}, ${"[]"}, ${"0"})
        returning "id"
      `);

    // Fallback column set: run_type, status and started_at are the columns this
    // table has carried since it was created. Every counter, list and cost
    // column carries a database default, so omitting them writes the same row.
    const seedRunOnBaseColumns = () =>
      db.execute(sql`
        insert into "automated_ingestion_runs" ("run_type", "status", "started_at")
        values (${runType}, 'running', ${startedAt})
        returning "id"
      `);

    let result: { rows: Record<string, unknown>[] };
    try {
      result = await seedRun();
    } catch (error) {
      if (!isUndefinedColumnError(error)) throw error;

      loggers.api.warn(
        `[AutomatedIngestion] Run table is missing column "${missingColumnName(error) ?? "unknown"}"; retrying the insert on the base column set (a migration has not been applied)`,
        { runType, error: errorMessageOf(error) || "Unknown error" }
      );

      result = await seedRunOnBaseColumns();
    }

    const id = result.rows[0]?.["id"];
    if (typeof id !== "string" || id.length === 0) {
      throw new Error("Failed to create ingestion run record");
    }

    return id;
  }

  /**
   * Update an existing run record with metrics.
   *
   * Why: #128 — runDailyDiscovery's Promise.race(executeDailyDiscovery(...),
   * timeout) never cancels the losing side. When the timeout wins, its
   * handler writes status='failed' through this method; the abandoned
   * executeDailyDiscovery call keeps running and can still reach its own
   * finalize write afterward, carrying a stale 'completed'/'partial'. Before
   * this fix that second write unconditionally replaced the row — downgrading
   * an already-terminal 'failed' status and resetting completedAt to a later,
   * wrong time. See the `finally`-block comment in executeDailyDiscovery for
   * the fuller race description.
   * What: A write that carries a terminal `status` (completed/failed/partial)
   * applies status and completedAt only WHERE the row's current status is
   * still 'running' — atomic in the UPDATE's WHERE clause, not read-then-
   * write, so two racing terminal writes can never both land. Zero rows
   * affected on such a write is ambiguous by itself: it could mean this
   * write lost the race (the row exists, already terminal) or that runId
   * does not exist at all (the pre-#128 error case). One follow-up
   * existence-only SELECT distinguishes them — a race loss logs and returns
   * normally; a genuinely missing row still throws, exactly as before #128.
   * A checkpoint write (no `status` field, see the ingest-loop call site
   * above) is NOT status-guarded: it still applies unconditionally against
   * just `id`, because a losing pipeline's real ingestion counts remain
   * useful even after the row is terminal, and because a checkpoint write
   * has never been the field that a race could make regress
   * (status/completedAt are). Zero rows affected on a checkpoint write
   * always means the run genuinely does not exist (no race-loss case is
   * possible for it), so that path keeps throwing without the extra SELECT.
   *
   * #132 added two fields to the same `updateData` builder —
   * `articlesSkippedStale` (computed every run since the freshness gate landed,
   * but never mapped, so it was silently dropped) and `candidateOutcomes`. Both
   * write only through this one path, so they inherit finalizeRun's retry and
   * the status guard above. Two arms keep them from costing a run its terminal
   * status: a serialization failure on the outcome list drops that one field
   * and writes the rest, and an undefined-column error naming either new column
   * (a deploy that reached production before migration 0013) retries the SAME
   * write without them. Any other error class still propagates unchanged.
   *
   * Test: `updateRun` status-guard and existence-check cases in
   * automated-ingestion.status-guard.test.ts; the #132 arms in
   * automated-ingestion.candidate-outcomes.test.ts. Existing #124 finalization
   * behavior (retry, checkpoint-vs-final split) is unchanged — see
   * automated-ingestion.run-finalization.test.ts.
   */
  async updateRun(runId: string, updates: Partial<IngestionResult>): Promise<void> {
    const db = getDb();
    if (!db) {
      console.warn("[AutomatedIngestion] Database not available, skipping run update");
      return;
    }

    try {
      console.log(`[AutomatedIngestion] Updating run ${runId} with status: ${updates.status}`);

      const updateData: Partial<AutomatedIngestionRun> = {};

      // The DB column only supports "running" | "completed" | "failed"
      // (see AutomatedIngestionRunStatus in lib/db/schema.ts), so a "partial"
      // run - one that ingested something but also hit errors - is stored as
      // "completed". Track the original value separately so the completedAt
      // stamping below still fires for it (see issue #104).
      const originalStatus = updates.status;
      if (updates.status !== undefined) {
        updateData.status = updates.status === "partial" ? "completed" : updates.status;
      }
      if (updates.articlesDiscovered !== undefined) {
        updateData.articlesDiscovered = updates.articlesDiscovered;
      }
      if (updates.articlesPassedQuality !== undefined) {
        updateData.articlesPassedQuality = updates.articlesPassedQuality;
      }
      if (updates.articlesIngested !== undefined) {
        updateData.articlesIngested = updates.articlesIngested;
      }
      if (updates.articlesSkipped !== undefined) {
        updateData.articlesSkipped = updates.articlesSkipped;
      }
      if (updates.articlesSkippedSemantic !== undefined) {
        updateData.articlesSkippedSemantic = updates.articlesSkippedSemantic;
      }
      // #132: the stale-skip count was computed every run and dropped here —
      // updateRun never mapped it and no column held it.
      if (updates.articlesSkippedStale !== undefined) {
        updateData.articlesSkippedStale = updates.articlesSkippedStale;
      }
      // #132: the outcome list is diagnostic detail; a serialization failure
      // must not take the run's terminal status and counters down with it.
      if (updates.candidateOutcomes !== undefined) {
        try {
          // #476: persistedRunCounts rides along as the list's leading entry.
          // #554: jsonb rejects a lone surrogate from any source, cut or not.
          updateData.candidateOutcomes = toWellFormedDeep(
            serializeCandidateOutcomes(updates.candidateOutcomes, updates.persistedRunCounts)
          );
        } catch (serializationError) {
          loggers.api.warn(
            "[AutomatedIngestion] Candidate outcomes could not be serialized; persisting the run row without them",
            {
              runId,
              error:
                serializationError instanceof Error
                  ? serializationError.message
                  : "Unknown serialization error",
            }
          );
        }
      }
      if (updates.rankingChanges !== undefined) {
        updateData.rankingChanges = updates.rankingChanges;
      }
      if (updates.estimatedCostUsd !== undefined) {
        updateData.estimatedCostUsd = updates.estimatedCostUsd.toFixed(4);
      }
      if (updates.errors !== undefined && updates.errors.length > 0) {
        // #554: an uncut provider error.message can carry a lone surrogate.
        updateData.errorLog = toWellFormedDeep(updates.errors);
      }
      if (updates.ingestedArticleIds !== undefined) {
        updateData.ingestedArticleIds = updates.ingestedArticleIds;
      }

      // Set completedAt when status changes from running to completed/failed/partial.
      // Must check the ORIGINAL status here, not updateData.status: "partial" is
      // remapped to "completed" for storage above, but the run has still finished
      // and needs a completion timestamp (issue #104).
      const isTerminalWrite =
        originalStatus === "completed" || originalStatus === "failed" || originalStatus === "partial";
      if (isTerminalWrite) {
        updateData.completedAt = new Date();
      }

      // #128: guard a terminal write with `status = 'running'` in the WHERE
      // clause itself so two racing terminal writes (see the doc comment
      // above) can never both apply — whichever lands first flips the row
      // out of 'running' and the second necessarily matches zero rows. A
      // checkpoint write (no status) stays guarded only by id, unchanged.
      const whereClause = isTerminalWrite
        ? and(eq(automatedIngestionRuns.id, runId), eq(automatedIngestionRuns.status, "running"))
        : eq(automatedIngestionRuns.id, runId);

      const applyUpdate = (data: Partial<AutomatedIngestionRun>) =>
        db.update(automatedIngestionRuns).set(data).where(whereClause).returning();

      let updateResult: Awaited<ReturnType<typeof applyUpdate>>;
      try {
        updateResult = await applyUpdate(updateData);
      } catch (error) {
        // #132: a deploy can reach production before the migration that adds
        // articles_skipped_stale and candidate_outcomes. Retry the SAME write
        // without those two fields so the terminal status and every existing
        // counter still land; any other error class propagates unchanged to
        // finalizeRun's retry.
        if (!isUndefinedNewRunColumnError(error)) throw error;

        loggers.api.warn(
          "[AutomatedIngestion] Run row is missing the #132 columns; retrying the write without them (migration 0013 not applied yet)",
          { runId, error: error instanceof Error ? error.message : "Unknown error" }
        );

        const legacyUpdateData: Partial<AutomatedIngestionRun> = { ...updateData };
        delete legacyUpdateData.articlesSkippedStale;
        delete legacyUpdateData.candidateOutcomes;
        updateResult = await applyUpdate(legacyUpdateData);
      }

      if (updateResult.length === 0) {
        // #128: zero rows on a terminal write is ambiguous by itself — it
        // means either this write lost the race (the row exists, but its
        // status column no longer reads 'running') or runId does not exist
        // at all (the pre-#128 behavior, which threw and surfaced into the
        // caller's result.errors). Collapsing both into a silent no-op would
        // swallow the genuinely-missing-run case that used to be reported;
        // one follow-up existence check keeps that distinction.
        if (isTerminalWrite) {
          const [existingRun] = await db
            .select({ status: automatedIngestionRuns.status })
            .from(automatedIngestionRuns)
            .where(eq(automatedIngestionRuns.id, runId))
            .limit(1);

          if (existingRun) {
            // Row exists but is no longer 'running' — this write lost the
            // race (see this method's doc comment above). Not an error.
            loggers.api.info(
              `[AutomatedIngestion] Run ${runId} terminal write skipped: row is no longer 'running' (already finalized by a competing write)`,
              { attemptedStatus: updates.status, currentStatus: existingRun.status }
            );
            return;
          }
        }
        throw new Error(`No ingestion run found with ID: ${runId}`);
      }

      loggers.api.info(`[AutomatedIngestion] Run ${runId} updated successfully`, {
        status: updates.status,
        articlesIngested: updates.articlesIngested,
      });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Unknown database error";
      loggers.api.error(`[AutomatedIngestion] Failed to update run ${runId}`, {
        error: errorMsg,
        updateData: updates.status ? { status: updates.status } : undefined,
      });
      throw new Error(`Database update failed: ${errorMsg}`);
    }
  }

  /**
   * Why: #124 — every run-row write used to go straight through updateRun()
   * from several different call sites, each with its own log-and-swallow
   * catch and no retry. When that single write failed (e.g. a dropped DB
   * connection near a serverless timeout), the row was abandoned silently:
   * status stuck 'running', completedAt null, every counter still the
   * create-time 0 — exactly what run 483bd3e8 (2026-08-29) shows, despite 9
   * article rows already carrying its ingestion_run_id. Centralizing every
   * write through this one retrying, never-throwing helper means a single
   * transient failure no longer strands the row, and every caller gets the
   * same behavior instead of re-implementing (or forgetting) it. Returning
   * whether the write ultimately persisted (rather than just swallowing)
   * restores parity with the pre-#124 success path, which appended a
   * "Status update failed" message to the returned result's `errors` on a
   * failed write — see the `finally` block in executeDailyDiscovery, the
   * only caller that acts on this return value.
   * What: Calls updateRun() and, on failure, retries exactly once after a
   * short delay. Never throws: a second failure is logged at error level
   * and swallowed rather than propagated, because a persistence failure
   * must never mask an otherwise successful or already-handled pipeline
   * result. Returns `true` when either attempt succeeded, `false` when both
   * failed.
   * Test: `finalizeRun` retry-then-succeed and swallow-second-failure cases,
   * plus the caller-side error-parity assertion, in
   * automated-ingestion.run-finalization.test.ts.
   */
  private async finalizeRun(runId: string, updates: Partial<IngestionResult>): Promise<boolean> {
    try {
      await this.updateRun(runId, updates);
      return true;
    } catch (firstError) {
      loggers.api.warn("[AutomatedIngestion] updateRun failed, retrying once", {
        runId,
        status: updates.status,
        error: firstError instanceof Error ? firstError.message : "Unknown error",
      });

      // Brief delay before the single retry — a transient connection drop
      // is the failure this is meant to recover from, not a sustained
      // outage (which the swallow below still handles safely).
      await new Promise((resolve) => setTimeout(resolve, 300));

      try {
        await this.updateRun(runId, updates);
        return true;
      } catch (secondError) {
        loggers.api.error("[AutomatedIngestion] updateRun failed twice; run row not persisted for this write", {
          runId,
          status: updates.status,
          articlesIngested: updates.articlesIngested,
          error: secondError instanceof Error ? secondError.message : "Unknown error",
        });
        return false;
      }
    }
  }

  /**
   * Get the status of a specific run
   */
  async getRunStatus(runId: string): Promise<AutomatedIngestionRun | null> {
    const db = getDb();
    if (!db) {
      console.warn("[AutomatedIngestion] Database not available");
      return null;
    }

    const [run] = await db
      .select()
      .from(automatedIngestionRuns)
      .where(eq(automatedIngestionRuns.id, runId))
      .limit(1);

    return run ?? null;
  }

  /**
   * Get recent ingestion runs
   */
  async getRecentRuns(limit: number = 10): Promise<AutomatedIngestionRun[]> {
    const db = getDb();
    if (!db) {
      console.warn("[AutomatedIngestion] Database not available");
      return [];
    }

    const runs = await db
      .select()
      .from(automatedIngestionRuns)
      .orderBy(desc(automatedIngestionRuns.createdAt))
      .limit(limit);

    return runs;
  }
}

// Singleton instance - lazily created on first access
let _automatedIngestionServiceInstance: AutomatedIngestionService | null = null;

/**
 * Get or create AutomatedIngestionService singleton instance
 * Uses lazy initialization to avoid build-time API key validation
 * @returns Singleton AutomatedIngestionService instance
 */
export function getAutomatedIngestionService(): AutomatedIngestionService {
  if (!_automatedIngestionServiceInstance) {
    _automatedIngestionServiceInstance = new AutomatedIngestionService();
  }
  return _automatedIngestionServiceInstance;
}
