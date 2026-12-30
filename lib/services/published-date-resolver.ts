/**
 * Effective published-date resolution for article inserts.
 *
 * Why: #132 — the insert path chose `metadata.publishedDate || analysis.published_date`,
 * so Tavily's self-reported date (almost always truthy) beat the date the LLM
 * read out of the article text. The 2026-09-03 06:00 UTC run ingested three
 * articles the same day with published dates of Aug 20, Aug 21 and Aug 30, and
 * `/api/news/recent?days=1` returned nothing. Resolution now runs after
 * extraction and analysis, where a second, independent date signal exists, and
 * records which signal won so a stale insert is diagnosable after the fact.
 * What: A deterministic precedence over the three available signals — the
 * LLM-extracted article date, the search provider's date, and the run's own
 * discovery time.
 * #590: a manual ingest with no stated date and no search date has no date (null).
 * #536: an automated candidate gets
 * a confirmed article date, the run clock (dateless recency), or a rejection.
 * Pure (clock injected), so it is unit-testable without a database or network.
 */

import { namesFullDate, PAGE_DATE_UNAVAILABLE, type PageDateSignal } from "./page-published-date"; // #536, #575
import type { DiscoveredVia } from "./tavily-search.service";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Maximum publisher clock skew tolerated on a forward-dated signal. A date more
 * than this far ahead of the run clock is a bad extraction, not a timezone
 * rounding artifact, so it is rejected rather than inserted as the freshest
 * article on the site.
 */
export const FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * The staleness window, in days. #575: the one definition; FRESHNESS_WINDOW_DAYS in
 * automated-ingestion.service.ts is this constant, so the gate, the page-date probe and the
 * insert path cannot disagree. Defined here so the insert path does not import the
 * discovery orchestrator (and its search-provider dependencies) to read one number.
 */
export const RESOLVER_WINDOW_DAYS = 14;

/** Which rule produced the effective published date. */
export type PublishedDateSource = "article" | "search" | "discovery" | "fallback";

export interface EffectivePublishedDate {
  /** #590: null when a manual ingest has no known date; never null on the automated path. */
  date: Date | null;
  source: PublishedDateSource;
}

/**
 * #536: why an automated candidate's date was refused. `stale_article_date`:
 * the article's own date is outside the window, or the candidate has no
 * article date and its search date is; `articleDate` is the deciding date.
 * `unverified_search_date`: no article date confirms the candidate's date —
 * only the search provider dated it, nothing dated it (window pass), or the
 * article page could not be read.
 */
export type PublishedDateRejectionReason = "stale_article_date" | "unverified_search_date";

/** #536: a typed refusal thrown before insert; nothing has been written. */
export class PublishedDateRejectedError extends Error {
  readonly reason: PublishedDateRejectionReason;
  /** ISO article date for `stale_article_date`; null otherwise. */
  readonly articleDate: string | null;

  constructor(reason: PublishedDateRejectionReason, articleDate: Date | null, detail: string) {
    super(`published_date_rejected: ${reason} (${detail})`);
    this.name = "PublishedDateRejectedError";
    this.reason = reason;
    this.articleDate = articleDate ? articleDate.toISOString() : null;
  }
}

export interface ResolvePublishedDateInput {
  /** `analysis.published_date` — read by the LLM out of the article text. */
  articleDate?: string | null;
  /**
   * #588: whether the page text the LLM read states `articleDate`'s day (`pageStatesDate`;
   * #595: `pageStatesPublicationDate` on the manual path). Both paths need `true` for the LLM
   * date to count.
   */
  articleDateOnPage?: boolean;
  /** `metadata.publishedDate` — the search provider's self-reported date. */
  searchDate?: string | null;
  /** #536: the fetched page's own date; null when it names none, PAGE_DATE_UNAVAILABLE when unread. */
  pageDate?: PageDateSignal;
  /** Which discovery pass found this candidate. Set only by the automated pipeline. */
  discoveredVia?: DiscoveredVia;
  /** The run's discovery time, as stamped when the freshness gate ran. */
  discoveredAt?: string | number | Date | null;
  /** Injectable clock, for deterministic tests. #536: an automated candidate defaults to `discoveredAt`. */
  nowMs?: number;
  /**
   * Freshness window. The ingestion pipeline passes the run's own window
   * (`options.days ?? FRESHNESS_WINDOW_DAYS`) so an operator-widened backfill
   * is not gated back down here; RESOLVER_WINDOW_DAYS applies when absent.
   */
  windowDays?: number;
}

/** #575: `value` unless it is a string that is only a year or a month ("2025"), which parses as January 1. */
function fullDateOnly<T>(value: T): T | null {
  return typeof value === "string" && value.trim() !== "" && !namesFullDate(value) ? null : value;
}

/** Parses to epoch ms, or NaN when the value is missing or unparseable. */
function parseMs(value: string | number | Date | null | undefined): number {
  if (value === null || value === undefined || value === "") return Number.NaN;
  const parsed = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(parsed) ? Number.NaN : parsed;
}

/**
 * True when `ms` is a real timestamp no more than `windowDays` behind `nowMs`
 * and no more than FUTURE_SKEW_MS ahead of it.
 */
function isUsableDate(ms: number, nowMs: number, windowDays: number): boolean {
  if (Number.isNaN(ms)) return false;
  const ageMs = nowMs - ms;
  if (ageMs < -FUTURE_SKEW_MS) return false;
  return ageMs <= windowDays * MS_PER_DAY;
}

/** #536: a real timestamp no more than FUTURE_SKEW_MS ahead of `nowMs`; a later one is a bad extraction. */
function isPastDate(ms: number, nowMs: number): boolean {
  return !Number.isNaN(ms) && nowMs - ms >= -FUTURE_SKEW_MS;
}

/** #536: an article date inside the window wins; outside it the candidate is stale. */
function articleDateInWindow(ms: number, nowMs: number, windowDays: number): EffectivePublishedDate {
  if (isUsableDate(ms, nowMs, windowDays)) return { date: new Date(ms), source: "article" };
  throw new PublishedDateRejectedError(
    "stale_article_date",
    new Date(ms),
    `article date outside ${windowDays}d window`
  );
}

/**
 * Why: See this file's header — the pre-#132 `||` made the search provider's date
 * unconditionally authoritative over the article's own text. #590: a manual ingest stored the
 * LLM's date without checking the page, and today's date when there was none.
 * What: For a manual ingest (no `discoveredVia`), the first of these that is a full date and not
 * more than FUTURE_SKEW_MS ahead:
 *   1. The publication date the page states: its `structured` date, else the LLM date when the
 *      page's byline states it (`articleDateOnPage === true`). #595: a bare `time_element`
 *      date can be an event's day and is never used; `manualPageDate` promotes a labelled one.
 *   2. The search date supplied with the ingest.
 * `source` is `article` or `search` inside the freshness window and `fallback` outside it; an
 * old date is stored, not refused. With neither, `date` is null and `source` is `fallback`.
 * #536: an automated candidate (`discoveredVia` set) uses `resolveAutomatedPublishedDate`.
 * Test: `resolveEffectivePublishedDate` cases in published-date-resolver.test.ts;
 * `tests/unit/manual-undated-ingest-590.test.ts`; `tests/unit/manual-event-date-595.test.ts`;
 * `tests/unit/search-date-verification-536.test.ts`; `tests/unit/jina-page-date-536.test.ts`.
 */
export function resolveEffectivePublishedDate(
  input: ResolvePublishedDateInput
): EffectivePublishedDate {
  // #536: only the automated pipeline sets discoveredVia; it never falls back.
  if (input.discoveredVia !== undefined) return resolveAutomatedPublishedDate(input);

  const { nowMs = Date.now(), windowDays = RESOLVER_WINDOW_DAYS } = input;
  // #536: an unread page has no date of its own.
  const pageDate = input.pageDate === PAGE_DATE_UNAVAILABLE ? null : input.pageDate;
  const pageMs = parseMs(pageDate?.value);
  // #590: an LLM date the page does not state is a guess; #575: a year-only date is not a date.
  const llmMs = input.articleDateOnPage === true ? parseMs(fullDateOnly(input.articleDate)) : Number.NaN;
  const statedMs = [
    pageDate?.strength === "structured" ? pageMs : Number.NaN,
    llmMs, // #595: no time_element date here
  ].find((ms) => isPastDate(ms, nowMs));
  if (statedMs !== undefined) {
    return { date: new Date(statedMs), source: isUsableDate(statedMs, nowMs, windowDays) ? "article" : "fallback" };
  }

  const searchMs = parseMs(fullDateOnly(input.searchDate));
  if (isPastDate(searchMs, nowMs)) {
    return { date: new Date(searchMs), source: isUsableDate(searchMs, nowMs, windowDays) ? "search" : "fallback" };
  }

  return { date: null, source: "fallback" }; // #590: unknown stays unknown, never today
}

/**
 * Why: #536 — any automated path that reached the manual fallback inserted an
 * untrusted date: a forward-dated search date, a search date that aged out
 * between gate and insert, or a stale LLM date on a window candidate Brave
 * returned undated.
 * What: Measures at the gate's clock (`discoveredAt`) unless `nowMs` is
 * injected, so gate and resolver judge the same window. Then, in order:
 *   1. The page could not be read (`PAGE_DATE_UNAVAILABLE`): throw
 *      `unverified_search_date`; the LLM date alone is not trusted.
 *   2. The article's own date decides: a `structured` page date, else the LLM
 *      date, else a `time_element` page date, taking the first that is not
 *      more than FUTURE_SKEW_MS ahead. Inside the window it wins as `article`;
 *      outside it throws `stale_article_date`. #588: the LLM date counts only
 *      when the page text states it (`articleDateOnPage === true`); an LLM date
 *      that is partial or not on the page, with no page date deciding, throws
 *      `unverified_search_date` — it is never judged, logged or dropped as absent.
 *   3. No article date: a stale past search date throws `stale_article_date`;
 *      any other search date (in window or forward-dated) throws
 *      `unverified_search_date`.
 *   4. No date at all: a recency candidate gets the run clock (`discovery`),
 *      because its pass asserted "last 24h". A window candidate, or a recency
 *      candidate with no usable `discoveredAt`, throws `unverified_search_date`.
 * Test: `tests/unit/search-date-verification-536.test.ts`; `tests/unit/jina-page-date-536.test.ts`.
 */
function resolveAutomatedPublishedDate(input: ResolvePublishedDateInput): EffectivePublishedDate {
  const { articleDate, searchDate, discoveredVia, pageDate, windowDays = RESOLVER_WINDOW_DAYS } = input;
  const discoveredMs = parseMs(input.discoveredAt);
  // #536: the gate's clock, so a date cannot age across the window edge between gate and insert.
  const nowMs = input.nowMs ?? (Number.isNaN(discoveredMs) ? Date.now() : discoveredMs);

  // #536: the page could not be read; an LLM date alone may come from a stray <time>.
  if (pageDate === PAGE_DATE_UNAVAILABLE) {
    throw new PublishedDateRejectedError("unverified_search_date", null, "article page could not be read");
  }

  // #536: the article's own date decides, structured page field first; the first past one wins.
  const pageMs = pageDate ? parseMs(pageDate.value) : Number.NaN;
  const structuredMs = pageDate?.strength === "structured" ? pageMs : Number.NaN;
  const timeMs = pageDate?.strength === "time_element" ? pageMs : Number.NaN;
  // #575: an LLM date that is only a year or a month ("2025") parses as January 1; it is not a date.
  const llmDate = fullDateOnly(articleDate);
  // #588: an LLM date the page text does not state (e.g. a placeholder 2025-01-01) is not a date.
  const llmOnPage = llmDate !== null && llmDate !== undefined && input.articleDateOnPage === true;
  const llmMs = llmOnPage ? parseMs(llmDate) : Number.NaN;
  const decidingMs = [structuredMs, llmMs, timeMs].find((ms) => isPastDate(ms, nowMs));
  if (decidingMs !== undefined) return articleDateInWindow(decidingMs, nowMs, windowDays);

  // #588: an unsupported LLM date makes the date unknown, not absent; absent would let a
  // dateless recency candidate take the run clock and insert as fresh.
  if (typeof articleDate === "string" && articleDate.trim() !== "" && !llmOnPage) {
    throw new PublishedDateRejectedError("unverified_search_date", null, "article date not stated on the page");
  }

  // #536: a search date is never trusted alone; a stale one is stale either way.
  const searchMs = parseMs(searchDate);
  if (isPastDate(searchMs, nowMs) && !isUsableDate(searchMs, nowMs, windowDays)) {
    throw new PublishedDateRejectedError(
      "stale_article_date",
      new Date(searchMs),
      `search date outside ${windowDays}d window, no article date`
    );
  }
  if (!Number.isNaN(searchMs)) {
    throw new PublishedDateRejectedError(
      "unverified_search_date",
      null,
      `search date ${new Date(searchMs).toISOString()} with no article date`
    );
  }

  // #536: only a dateless recency candidate keeps the run clock; a dateless window candidate cannot be dated.
  if (discoveredVia === "recency" && !Number.isNaN(discoveredMs)) {
    return { date: new Date(discoveredMs), source: "discovery" };
  }
  throw new PublishedDateRejectedError("unverified_search_date", null, `${discoveredVia} candidate with no date`);
}

/**
 * Why: #595 — the dry-run preview showed the LLM or search date unchecked, while the insert
 * stored another date or none. #586: a year-only "2025" must not preview as January 1.
 * What: The date an insert with the same input stores, else undefined: none is stored, or an
 * automated candidate is refused. Any other error propagates.
 * Test: `tests/unit/manual-event-date-595.test.ts`; `tests/unit/dry-run-published-date-586.test.ts`.
 */
export function previewPublishedDate(input: ResolvePublishedDateInput): Date | undefined {
  try {
    return resolveEffectivePublishedDate(input).date ?? undefined;
  } catch (error) {
    if (error instanceof PublishedDateRejectedError) return undefined;
    throw error;
  }
}
