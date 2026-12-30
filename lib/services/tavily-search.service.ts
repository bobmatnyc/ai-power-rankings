/**
 * Tavily Search Service
 *
 * Provides AI news discovery using the Tavily Search API.
 * Tavily is optimized for AI/LLM applications with better relevance
 * for technical content and news.
 *
 * @see https://tavily.com/
 */

import { loggers } from '@/lib/logger';
import { buildToolAnchoredQueryPlan, loadTrackedToolNames, RECENCY_RELEASE_QUERY } from './discovery-queries'; // #516: plan carries the group id
import { buildVendorPassRequest, vendorDomainGroupId } from './vendor-discovery-pass'; // #516
import { ProviderApiError } from './provider-api-error'; // #367
import { safeProviderErrorText } from './provider-error-text'; // #596
import { recordCrawlUsage, tavilyCredits } from './provider-usage'; // #392
import { UNRESOLVABLE_EXCLUDE_DOMAINS } from './teaser-detection'; // #476
import { countedPass, type DiscoveryPassGroups, type DiscoveryPassListener } from './discovery-pass-counts'; // #476, #516

/**
 * Which discovery pass produced a result.
 *
 * Why: #132 — the `time_range: 'day'` recency pass (#125) and the broader
 * `days`-bounded window pass return the same shape, so once their results were
 * merged nothing downstream could tell them apart. Tavily's self-reported
 * `published_date` is frequently weeks stale even for a page the recency pass
 * just returned as last-24h content, and every freshness mechanism in the
 * pipeline keyed off that one field — so a same-day article was gated, sorted,
 * and finally inserted as if it were a month old.
 * What: `'recency'` means the result came from the `time_range: 'day'` pass —
 * Tavily itself asserts the page is from the last day, independent of the date
 * string it reports. `'window'` means the result came from the broader
 * `days`-bounded pass (or a supplementary query), where the reported date is
 * the only freshness signal available.
 * Test: `dedupeSearchResultsPreferRecency` cases in
 * tavily-search.service.recency-tagging.test.ts.
 */
export type DiscoveredVia = "recency" | "window";

/**
 * Search result structure from Tavily API
 */
export interface TavilySearchResult {
  title: string;
  url: string;
  description: string;
  source: string;
  publishedDate: string | null;
  content?: string;
  score: number;
  // #132: records which pass found this result, so downstream freshness logic
  // stops treating Tavily's published_date as the only signal.
  discoveredVia: DiscoveredVia;
  // #537: set on a recency result whose URL a window pass also returned, so the
  // recency-only off-topic rule leaves it to the scorer.
  alsoInWindowPass?: true;
}

/**
 * Why: #132 — merging the recency and window passes deduplicated by URL
 * FIRST-SEEN. That kept the recency entry only because the recency pass
 * happens to be pushed first; any reordering of the passes would silently drop
 * the recency tag for a URL both passes returned, and with it the only
 * same-day signal that does not depend on Tavily's published_date.
 * What: Deduplicates by URL and, on a collision, keeps the `'recency'`-tagged
 * entry BY TAG rather than by array position. Position still decides output
 * ordering (the first occurrence keeps its slot) and still breaks ties when
 * both entries carry the same tag. #537: when a recency entry and a window
 * entry share a URL, the kept recency object gets `alsoInWindowPass: true`.
 * The object is flagged in place, not copied, because the per-pass funnel
 * attributes results by object identity.
 * Test: `dedupeSearchResultsPreferRecency` cases in
 * tavily-search.service.recency-tagging.test.ts, including one with the push
 * order deliberately reversed; the flag in tests/unit/candidate-prefilter-537.test.ts.
 */
export function dedupeSearchResultsPreferRecency(
  results: TavilySearchResult[]
): TavilySearchResult[] {
  const byUrl = new Map<string, TavilySearchResult>();

  for (const result of results) {
    const existing = byUrl.get(result.url);
    if (!existing) {
      byUrl.set(result.url, result);
      continue;
    }
    // #537: a recency URL that a window pass also returned is not recency-only.
    if (existing.discoveredVia !== result.discoveredVia) {
      const recencyEntry = existing.discoveredVia === "recency" ? existing : result;
      recencyEntry.alsoInWindowPass = true;
    }
    // Map.set on an existing key preserves the original insertion position,
    // so upgrading the tag never reorders the output.
    if (existing.discoveredVia !== "recency" && result.discoveredVia === "recency") {
      byUrl.set(result.url, result);
    }
  }

  return [...byUrl.values()];
}

/**
 * Raw result item from Tavily API
 */
interface TavilyApiResult {
  title: string;
  url: string;
  content: string;
  raw_content?: string;
  score: number;
  published_date?: string;
}

/**
 * Tavily API response structure
 */
interface TavilyApiResponse {
  query: string;
  follow_up_questions?: string[];
  answer?: string;
  images?: string[];
  results: TavilyApiResult[];
  response_time: number;
}

/**
 * Service for discovering AI news using Tavily Search API
 */
export class TavilySearchService {
  private readonly apiKey: string;
  private readonly baseUrl = 'https://api.tavily.com/search';

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.TAVILY_API_KEY || '';

    if (!this.apiKey) {
      console.warn('[TavilySearch] No API key configured. Service will not function.');
    }
  }

  /**
   * Check if the service is properly configured
   */
  isConfigured(): boolean {
    return !!this.apiKey;
  }

  /**
   * Search for AI coding news using Tavily
   *
   * @param options - Search options
   * @returns Promise resolving to array of search results
   */
  async searchAINews(options: {
    maxResults?: number;
    searchDepth?: 'basic' | 'advanced';
    includeDomains?: string[];
    topic?: 'general' | 'news';
    days?: number;
    /**
     * #125: when true (and topic is "news"), issues an extra pass with
     * `time_range: 'day'` — Tavily's documented recency filter — ahead of the
     * broader `days`-bounded pass below. Opt-in rather than default-on so
     * every OTHER searchAINews caller (e.g. the admin test-search route)
     * keeps its exact current request shape; the automated-ingestion pipeline
     * is the only caller that turns it on.
     */
    includeRecentPass?: boolean;
    /**
     * #476: when true, the supplementary pass sends VENDOR_RELEASE_QUERY with
     * `include_domains` = TOOL_VENDOR_DOMAINS instead of the second rotated
     * tool query with the caller's `includeDomains`. The recency and primary
     * passes are unchanged. Opt-in for the same reason as includeRecentPass:
     * only the automated-ingestion pipeline turns it on.
     * #516: that pass sends topic "general", one rotated vendor domain group and
     * a `start_date` window instead of `days` (see vendor-discovery-pass.ts).
     */
    vendorSupplementaryPass?: boolean;
    /** #476: told each pass's result count once, or null when the pass threw. */
    onPass?: DiscoveryPassListener;
  } = {}): Promise<TavilySearchResult[]> {
    if (!this.apiKey) {
      loggers.api.warn('[TavilySearch] API key not configured, returning empty results');
      return [];
    }

    const {
      maxResults = 20,
      // Default to "advanced" depth to preserve historical behavior for all
      // callers of searchAINews. Cost-sensitive callers (e.g. the automated
      // ingestion pipeline) opt into "basic" depth explicitly at the call site,
      // so the cost reduction is scoped to ingestion rather than applied globally.
      searchDepth = 'advanced',
      includeDomains = [],
      topic = 'news',
      days,
      includeRecentPass = false,
      vendorSupplementaryPass = false,
      onPass,
    } = options;

    const results: TavilySearchResult[] = [];

    // #476: tool-anchored queries rotated daily; same call count as before
    // (recency pass + primary + one supplementary = 3 searches).
    // #516: with the vendor pass on, only one rotated query is sent. Asking for 2 plans
    // advanced the slot by 2 a day, so an even group count ran only the even slots.
    const [primaryPlan, ...supplementaryPlans] = buildToolAnchoredQueryPlan(
      await loadTrackedToolNames(),
      new Date(),
      vendorSupplementaryPass ? 1 : 2
    );
    const primaryQuery = primaryPlan.query;
    const primaryGroups: DiscoveryPassGroups = { queryGroup: primaryPlan.queryGroup };

    try {
      // #125: recent-first pass. Tavily ranks results by relevance, not
      // recency (confirmed against the current API reference — there is no
      // sort-by-date option), and a same-day story can rank below a more
      // established multi-day-old one on relevance alone, keeping it out of
      // the top `maxResults` entirely rather than merely ranking it lower.
      // `time_range: 'day'` (documented, topic-independent per the API
      // reference) is the provider-supported way to force retrieval of
      // last-24h content instead of hoping relevance ranking surfaces it.
      // This ADDS candidates ahead of the broader pass below rather than
      // narrowing it, so total volume is not reduced — a day with no
      // same-day story still gets the full broader-window result set.
      //
      // #125 (code-critic follow-up on bbf43787): this pass gets its OWN
      // try/catch. It must degrade to "no recency pass" on a transient
      // failure, not abort the primary/supplementary passes below it — the
      // comment above already promised "additive, never narrowing" and a
      // shared try block broke that promise (a failure here previously
      // propagated out of searchAINews entirely, failing the whole run when
      // Brave wasn't configured as a fallback).
      if (includeRecentPass && topic === 'news') {
        try {
          // #476: countedPass reports this pass's count (or failure) once.
          const recentResults = await countedPass('recency', onPass, () =>
            this.executeSearch(RECENCY_RELEASE_QUERY, { // #516: its own query, not the rotated one
              maxResults: 10,
              searchDepth,
              includeDomains,
              topic,
              timeRange: 'day',
              // #132: tag every result this pass returns, so the freshness gate
              // and sort downstream can trust the pass instead of the date.
              discoveredVia: 'recency',
            })
          );
          results.push(...recentResults);
        } catch (error) {
          loggers.api.warn('[TavilySearch] Recency pass failed, continuing with broader pass only', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });
          // Fall through — the broader days-bounded pass below still runs.
        }
      }

      // Execute primary query
      // #476: countedPass reports this pass's count (or failure) once.
      const primaryResults = await countedPass('primary', onPass, () =>
        this.executeSearch(primaryQuery, {
          maxResults,
          searchDepth,
          includeDomains,
          topic,
          days,
        }),
        primaryGroups // #516
      );
      results.push(...primaryResults);

      // #476: the vendor pass replaces the second rotated tool query with a
      // broad release query restricted to vendor first-party domains.
      // #516: topic "general" plus a start_date window — see vendor-discovery-pass.ts.
      const supplementary: Array<{ query: string; window: SearchWindow; groups: DiscoveryPassGroups }> =
        vendorSupplementaryPass
          ? [vendorPassSearch(new Date(), days)]
          : supplementaryPlans.map(({ query, queryGroup }) => ({
              query,
              window: { includeDomains, topic, days },
              groups: { queryGroup }, // #516
            }));

      // Execute supplementary queries for better coverage
      // #476: the vendor pass is named `vendor` in its count line.
      const supplementaryPassName = vendorSupplementaryPass ? 'vendor' : 'supplementary';
      for (const { query, window, groups } of supplementary) {
        const supplementaryResults = await countedPass(
          supplementaryPassName,
          onPass,
          () =>
            this.executeSearch(query, {
              maxResults: 10,
              searchDepth: 'basic',
              ...window,
            }),
          groups // #516
        );
        results.push(...supplementaryResults);
      }

      // #132: deduplicate by URL keeping the recency-tagged entry BY TAG, not
      // by array position — see dedupeSearchResultsPreferRecency().
      const deduplicated = dedupeSearchResultsPreferRecency(results);

      loggers.api.info('[TavilySearch] Search completed', {
        totalResults: results.length,
        deduplicatedResults: deduplicated.length,
      });

      return deduplicated;
    } catch (error) {
      loggers.api.error('[TavilySearch] Search failed', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  }

  /**
   * Execute a single search query
   */
  private async executeSearch(
    query: string,
    options: {
      maxResults: number;
      searchDepth: 'basic' | 'advanced';
      includeDomains?: string[];
      topic?: 'general' | 'news';
      days?: number;
      // #125: Tavily's documented recency filter (see the Tavily API
      // reference — `time_range` accepts day/week/month/year and, per its
      // description, is not restricted to topic="news"). Distinct from
      // `days`: this is a discrete bucket, not an arbitrary day count.
      timeRange?: 'day' | 'week' | 'month' | 'year';
      // #516: `start_date` (YYYY-MM-DD) and `filter_by_published_date`, both in
      // the Tavily search reference for every topic; used by the vendor pass.
      startDate?: string;
      filterByPublishedDate?: boolean;
      // #132: which pass this call represents; defaults to the broader window.
      discoveredVia?: DiscoveredVia;
    }
  ): Promise<TavilySearchResult[]> {
    const {
      maxResults,
      searchDepth,
      includeDomains = [],
      topic = 'news',
      days,
      timeRange,
      startDate,
      filterByPublishedDate,
      discoveredVia = 'window',
    } = options;

    const requestBody: Record<string, unknown> = {
      api_key: this.apiKey,
      query,
      search_depth: searchDepth,
      max_results: maxResults,
      include_answer: false,
      include_raw_content: false,
      topic,
      // #476: aggregator/wrapper hosts never resolve to a publisher page; the
      // pipeline would drop them as skipped_unresolvable_host anyway.
      exclude_domains: [...UNRESOLVABLE_EXCLUDE_DOMAINS],
    };

    // Add domain filtering if specified
    if (includeDomains.length > 0) {
      requestBody.include_domains = includeDomains;
    }

    // Add days lookback if specified
    if (days !== undefined) {
      requestBody.days = days;
    }

    // #125: recency filter for the recent-first pass (see searchAINews)
    if (timeRange !== undefined) {
      requestBody.time_range = timeRange;
    }

    // #516: date window for the vendor pass (topic "general" has no `days`).
    if (startDate !== undefined) {
      requestBody.start_date = startDate;
    }
    if (filterByPublishedDate) {
      requestBody.filter_by_published_date = true;
    }

    loggers.api.debug('[TavilySearch] Executing search', {
      query: query.substring(0, 100) + '...',
      maxResults,
      searchDepth,
      topic,
      days,
      timeRange,
      startDate,
    });

    const response = await fetch(this.baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorText = safeProviderErrorText(await response.text(), this.apiKey); // #596
      // #367: typed, so a key/auth failure is never read as a news-site refusal.
      throw new ProviderApiError('tavily', response.status, `Tavily API error: ${response.status} - ${errorText}`);
    }

    const data: TavilyApiResponse = await response.json();
    // #392: one ledger row per billed search; never throws, so the crawl is unaffected.
    await recordCrawlUsage({
      provider: 'tavily',
      operation: 'search',
      units: tavilyCredits({ operation: 'search', depth: searchDepth, body: data }),
    });

    return data.results.map((result) => this.mapToSearchResult(result, discoveredVia));
  }

  /**
   * Map Tavily API result to our standard format
   */
  private mapToSearchResult(
    result: TavilyApiResult,
    discoveredVia: DiscoveredVia = 'window'
  ): TavilySearchResult {
    // Extract domain from URL
    let source = '';
    try {
      const url = new URL(result.url);
      source = url.hostname.replace('www.', '');
    } catch {
      source = 'unknown';
    }

    return {
      title: result.title || 'Untitled',
      url: result.url,
      description: result.content?.substring(0, 500) || '',
      source,
      publishedDate: result.published_date || null,
      content: result.content,
      score: result.score,
      discoveredVia,
    };
  }

  /**
   * Test the search with a simple query
   */
  async testSearch(query: string): Promise<TavilySearchResult[]> {
    if (!this.apiKey) {
      throw new Error('Tavily API key not configured');
    }

    return this.executeSearch(query, {
      maxResults: 10,
      searchDepth: 'basic',
      topic: 'news',
    });
  }
}

/** #516: the topic, domain and date fields one supplementary search sends. */
interface SearchWindow {
  includeDomains: string[];
  topic: 'general' | 'news';
  days?: number;
  startDate?: string;
  filterByPublishedDate?: boolean;
}

/** #516: the vendor pass's query, window and domain group id for `now` and the run's lookback. */
function vendorPassSearch(
  now: Date,
  days: number | undefined
): { query: string; window: SearchWindow; groups: DiscoveryPassGroups } {
  const request = buildVendorPassRequest(now, days);
  return {
    query: request.query,
    groups: { domainGroup: vendorDomainGroupId(now, days) }, // #516
    window: {
      includeDomains: request.includeDomains,
      topic: request.topic,
      startDate: request.startDate,
      filterByPublishedDate: request.filterByPublishedDate,
    },
  };
}

// Singleton instance
let tavilySearchServiceInstance: TavilySearchService | null = null;

/**
 * Get the singleton TavilySearchService instance
 */
export function getTavilySearchService(): TavilySearchService {
  if (!tavilySearchServiceInstance) {
    tavilySearchServiceInstance = new TavilySearchService();
  }
  return tavilySearchServiceInstance;
}
