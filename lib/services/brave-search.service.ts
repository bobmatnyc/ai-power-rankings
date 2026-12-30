/**
 * Brave Search Service
 *
 * Provides AI news discovery using the Brave Search API.
 * Features analyst-style queries targeting tech news sites and AI coding tools,
 * with day-of-week rotation for supplementary queries.
 *
 * @see https://api.search.brave.com/
 */

import { loggers } from '@/lib/logger';
import { buildToolAnchoredQueries, loadTrackedToolNames } from './discovery-queries';
import { ProviderApiError } from './provider-api-error'; // #596
import { safeProviderErrorText } from './provider-error-text'; // #596
import { recordCrawlUsage } from './provider-usage'; // #392

/**
 * Search result structure from Brave Search API
 */
export interface BraveSearchResult {
  title: string;
  url: string;
  description: string;
  source: string;
  publishedDate: string | null;
  age: string | null;
}

/**
 * Raw result item from Brave Search API
 */
interface BraveApiResultItem {
  title?: string;
  url?: string;
  description?: string;
  page_age?: string;
  age?: string;
  meta_url?: {
    hostname?: string;
  };
}

/**
 * Raw Brave Search API response structure
 */
interface BraveApiResponse {
  web?: {
    results?: BraveApiResultItem[];
  };
}

/**
 * Service for discovering AI news using Brave Search API
 */
export class BraveSearchService {
  private readonly apiKey: string;
  private readonly baseUrl = 'https://api.search.brave.com/res/v1/web/search';

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.BRAVE_SEARCH_API_KEY || '';

    if (!this.apiKey) {
      console.warn('[BraveSearch] No API key configured. Service will not function.');
    }
  }

  /**
   * Search for AI news using primary and supplementary queries
   *
   * @param freshness - Search freshness: 'pd' (past day) or 'pw' (past week)
   * @returns Promise resolving to array of search results
   * @throws #596: the first query's error when every query failed, so the caller never
   * reads an outage as an empty search. A partial failure returns the other results.
   */
  async searchAINews(freshness: 'pd' | 'pw' = 'pd'): Promise<BraveSearchResult[]> {
    if (!this.apiKey) {
      loggers.api.warn('[BraveSearch] API key not configured, returning empty results');
      return [];
    }

    const results: BraveSearchResult[] = [];
    const failures: unknown[] = []; // #596

    // #476: tool-anchored queries rotated daily (2 searches, as before).
    const queries = buildToolAnchoredQueries(await loadTrackedToolNames(), new Date(), 2);
    for (const query of queries) {
      try {
        results.push(...(await this.executeSearch(query, freshness)));
      } catch (error) {
        failures.push(error); // #596: logged by executeSearch; the next query still runs
      }
    }
    if (failures.length > 0 && failures.length === queries.length) throw failures[0]; // #596

    // Deduplicate by URL
    const seen = new Set<string>();
    const deduplicated = results.filter((result) => {
      if (seen.has(result.url)) {
        return false;
      }
      seen.add(result.url);
      return true;
    });

    loggers.api.info('[BraveSearch] Search completed', {
      totalResults: deduplicated.length,
      freshness,
    });

    return deduplicated;
  }

  /**
   * Execute a single search query against Brave Search API
   *
   * @param query - Search query string
   * @param freshness - Search freshness parameter
   * @returns Promise resolving to array of search results
   * @throws ProviderApiError when Brave answers non-2xx or the request fails (#596)
   */
  private async executeSearch(
    query: string,
    freshness: 'pd' | 'pw'
  ): Promise<BraveSearchResult[]> {
    try {
      const params = new URLSearchParams({
        q: query,
        freshness,
        count: '20',
        result_filter: 'web',
      });

      const url = `${this.baseUrl}?${params.toString()}`;

      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip',
          'X-Subscription-Token': this.apiKey,
        },
      });

      if (!response.ok) {
        // #596: thrown, not returned as an empty result; logged once by the catch below.
        const errorText = safeProviderErrorText(await response.text(), this.apiKey);
        throw new ProviderApiError(
          'brave',
          response.status,
          `Brave Search API error: ${response.status} - ${errorText}`
        );
      }

      // #392: one ledger row per billed request; never throws, so results are unchanged.
      await recordCrawlUsage({ provider: 'brave', operation: 'search', units: 1 });

      const data: BraveApiResponse = await response.json();

      if (!data.web?.results || !Array.isArray(data.web.results)) {
        loggers.api.warn('[BraveSearch] No results in response', {
          query: query.substring(0, 100),
        });
        return [];
      }

      return data.web.results.map((result) => this.mapToSearchResult(result));
    } catch (error) {
      // #596: a fetch fault can quote the key header, so its text is cleaned here too.
      const failure =
        error instanceof ProviderApiError
          ? error
          : new ProviderApiError(
              'brave',
              undefined,
              `Brave Search request failed: ${safeProviderErrorText(
                error instanceof Error ? error.message : 'Unknown error',
                this.apiKey
              )}`
            );
      loggers.api.error('[BraveSearch] Execute search failed', {
        status: failure.status,
        error: failure.message,
        query: query.substring(0, 100),
      });
      throw failure;
    }
  }

  /**
   * Map Brave API result to BraveSearchResult interface
   *
   * @param result - Raw result from Brave API
   * @returns Mapped BraveSearchResult
   */
  private mapToSearchResult(result: BraveApiResultItem): BraveSearchResult {
    // Extract source from hostname
    let source = 'Unknown';
    if (result.meta_url?.hostname) {
      source = result.meta_url.hostname.replace('www.', '');
    } else if (result.url) {
      try {
        const urlObj = new URL(result.url);
        source = urlObj.hostname.replace('www.', '');
      } catch {
        // Keep default 'Unknown'
      }
    }

    return {
      title: result.title || 'Untitled',
      url: result.url || '',
      description: result.description || '',
      source,
      publishedDate: result.page_age || null,
      age: result.age || null,
    };
  }

  /**
   * Check if the Brave Search service is available and configured
   *
   * @returns True if service is configured and ready to use
   */
  isAvailable(): boolean {
    return !!this.apiKey;
  }
}

/**
 * Singleton instance for application-wide use
 */
let braveSearchServiceInstance: BraveSearchService | null = null;

/**
 * Get or create Brave Search service instance
 *
 * @returns Singleton Brave Search service
 */
export function getBraveSearchService(): BraveSearchService {
  if (!braveSearchServiceInstance) {
    braveSearchServiceInstance = new BraveSearchService();
  }
  return braveSearchServiceInstance;
}
