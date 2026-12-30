/**
 * Tavily Extract Service
 *
 * Provides webpage content extraction using the Tavily Extract API.
 * Tavily Extract is optimized for clean, structured content extraction
 * with intelligent content parsing and markdown formatting.
 *
 * @see https://docs.tavily.com/documentation/api-reference/endpoint/extract
 */

import { loggers } from '@/lib/logger';
import { ProviderApiError } from './provider-api-error'; // #367
import { recordCrawlUsage, tavilyCredits } from './provider-usage'; // #392
import { stripUserinfo } from './url-identity'; // #516

/**
 * Result from Tavily Extract API for a single URL
 */
export interface TavilyExtractResult {
  url: string;
  raw_content?: string;
  images?: string[];
  favicon?: string;
}

/**
 * Failed extraction result
 */
export interface TavilyExtractFailedResult {
  url: string;
  error: string;
}

/**
 * Tavily Extract API response
 */
interface TavilyExtractResponse {
  results: TavilyExtractResult[];
  failed_results?: TavilyExtractFailedResult[];
  response_time: number;
  usage?: {
    credits: number;
  };
  request_id: string;
}

/**
 * Options for extracting content
 */
export interface TavilyExtractOptions {
  query?: string;
  chunks_per_source?: number; // 1-5, default: 3
  extract_depth?: 'basic' | 'advanced';
  include_images?: boolean;
  include_favicon?: boolean;
  format?: 'markdown' | 'text';
  timeout?: number; // 1.0-60.0 seconds
  include_usage?: boolean;
}

/**
 * Service for extracting webpage content using Tavily Extract API
 */
export class TavilyExtractService {
  private readonly apiKey: string;
  private readonly baseUrl = 'https://api.tavily.com/extract';
  private readonly maxRetries = 3;
  private readonly retryDelay = 1000; // 1 second

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.TAVILY_API_KEY || '';

    if (!this.apiKey) {
      loggers.api.warn('[TavilyExtract] No API key configured. Service will not function.');
    }
  }

  /**
   * Check if the service is properly configured
   */
  isAvailable(): boolean {
    return !!this.apiKey;
  }

  /**
   * Extract content from a single URL with retry logic
   *
   * @param url - URL to extract content from
   * @param options - Extraction options
   * @returns Promise resolving to extracted content or null on failure
   */
  async extractContent(
    url: string,
    options: TavilyExtractOptions = {}
  ): Promise<string | null> {
    if (!this.apiKey) {
      loggers.api.warn('[TavilyExtract] API key not configured, cannot extract content');
      return null;
    }

    const {
      extract_depth = 'basic',
      format = 'markdown',
      timeout = 10,
      chunks_per_source = 5,
    } = options;

    let lastError: Error | null = null;

    // Retry loop
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        loggers.api.info('[TavilyExtract] Attempting content extraction', {
          url: url.substring(0, 100),
          attempt,
          maxRetries: this.maxRetries,
          extract_depth,
          format,
        });

        const requestBody: Record<string, unknown> = {
          api_key: this.apiKey,
          urls: [stripUserinfo(url)], // #516: Tavily answers 400 "Invalid URL format" to userinfo
          extract_depth,
          format,
          timeout,
          chunks_per_source,
          include_images: options.include_images ?? false,
          include_favicon: options.include_favicon ?? false,
          // #392: ask for `usage.credits` so the ledger records Tavily's own count.
          include_usage: options.include_usage ?? true,
        };

        // Add optional query if provided
        if (options.query) {
          requestBody['query'] = options.query;
        }

        const response = await fetch(this.baseUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
          const errorText = await response.text();
          // #367: Tavily's own HTTP status, typed so it never auto-blocks the article's
          // domain. A per-URL "Extraction failed" below is the site's error and stays plain.
          throw new ProviderApiError(
            'tavily',
            response.status,
            `Tavily Extract API error: ${response.status} - ${errorText}`
          );
        }

        const data: TavilyExtractResponse = await response.json();
        // #392: one ledger row per billed extract attempt; never throws into the retry loop.
        await recordCrawlUsage({
          provider: 'tavily',
          operation: 'extract',
          units: tavilyCredits({
            operation: 'extract',
            depth: extract_depth,
            body: data,
            extractedUrls: (data.results ?? []).filter((r) => r.raw_content).length,
          }),
        });

        // Check if extraction succeeded
        if (data.results && data.results.length > 0 && data.results[0].raw_content) {
          const content = data.results[0].raw_content;

          loggers.api.info('[TavilyExtract] Content extraction successful', {
            url: url.substring(0, 100),
            contentLength: content.length,
            attempt,
            responseTime: data.response_time,
          });

          return content;
        }

        // Check for failed results
        if (data.failed_results && data.failed_results.length > 0) {
          const failedResult = data.failed_results[0];
          throw new Error(`Extraction failed: ${failedResult.error}`);
        }

        // No content extracted
        loggers.api.warn('[TavilyExtract] No content extracted', {
          url: url.substring(0, 100),
          attempt,
        });

        return null;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const errorMessage = lastError.message;

        loggers.api.warn('[TavilyExtract] Extraction attempt failed', {
          url: url.substring(0, 100),
          attempt,
          maxRetries: this.maxRetries,
          error: errorMessage,
        });

        // #367: Tavily's own 401/403 is an auth failure. Rethrow it before the text
        // checks below, which would turn a body saying "api key" or "404" into a silent
        // null; retrying a rejected key cannot succeed either.
        if (lastError instanceof ProviderApiError && (lastError.status === 401 || lastError.status === 403)) {
          throw lastError;
        }

        // Don't retry on certain errors
        // #516: Tavily writes "Invalid URL format" and "API key"; the checks were case-sensitive, so a 400
        // for a malformed URL was retried 3 times.
        const lowerMessage = errorMessage.toLowerCase();
        // #575: Tavily's own 402/429/432 naming the API key is a billing or quota failure, not a bad
        // page. Rethrow it typed, never as null, so the caller's billing alarm still fires.
        // #586: keyed on the status, not only the text: a 402/429/432 body may carry "404" or
        // "invalid url" (a request id, an echoed URL), and the null below would hide it.
        const billingOrQuota =
          lastError instanceof ProviderApiError &&
          (lastError.status === 402 || lastError.status === 429 || lastError.status === 432);
        if (lastError instanceof ProviderApiError && lowerMessage.includes('api key')) {
          throw lastError;
        }
        if (
          !billingOrQuota && // #586: a billing or quota error is retried, then thrown
          (lowerMessage.includes('404') ||
            lowerMessage.includes('invalid url') ||
            lowerMessage.includes('api key'))
        ) {
          loggers.api.info('[TavilyExtract] Non-retryable error, stopping attempts', {
            url: url.substring(0, 100),
            error: errorMessage,
          });
          return null;
        }

        // Wait before retrying (exponential backoff)
        if (attempt < this.maxRetries) {
          const delay = this.retryDelay * Math.pow(2, attempt - 1);
          loggers.api.info('[TavilyExtract] Waiting before retry', {
            url: url.substring(0, 100),
            delayMs: delay,
            nextAttempt: attempt + 1,
          });
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }

    // All retries exhausted
    loggers.api.error('[TavilyExtract] All extraction attempts failed', {
      url: url.substring(0, 100),
      attempts: this.maxRetries,
      finalError: lastError?.message ?? 'Unknown error',
    });

    // #125: previously returned null here, discarding the provider's error
    // (status + message) once retries were exhausted. The caller
    // (AutomatedIngestionService.fetchArticleContent) needs that text to
    // decide whether the SOURCE refused the request (401/403/429) and the
    // domain should be auto-blocked, versus some other failure. Throwing
    // makes this consistent with JinaReaderService.fetchArticle, which
    // already throws on failure for the same reason.
    throw lastError ?? new Error('Tavily Extract failed after all retries');
  }

  /**
   * Extract content from multiple URLs (batch operation)
   *
   * @param urls - Array of URLs to extract content from
   * @param options - Extraction options
   * @returns Promise resolving to array of results (null for failed extractions)
   */
  async extractBatch(
    urls: string[],
    options: TavilyExtractOptions = {}
  ): Promise<Array<{ url: string; content: string | null }>> {
    if (!this.apiKey) {
      loggers.api.warn('[TavilyExtract] API key not configured, cannot extract content');
      return urls.map((url) => ({ url, content: null }));
    }

    loggers.api.info('[TavilyExtract] Batch extraction started', {
      urlCount: urls.length,
    });

    // Extract content from each URL sequentially to respect rate limits
    const results: Array<{ url: string; content: string | null }> = [];

    for (const url of urls) {
      // #125: extractContent() now throws once its retries are exhausted
      // (see above) so its caller can inspect the provider's error. This
      // batch method's contract is "null for failed extractions" for every
      // URL, so catch here and keep that contract instead of letting one
      // URL's failure abort the rest of the batch.
      try {
        const content = await this.extractContent(url, options);
        results.push({ url, content });
      } catch {
        results.push({ url, content: null });
      }
    }

    const successCount = results.filter((r) => r.content !== null).length;
    loggers.api.info('[TavilyExtract] Batch extraction completed', {
      urlCount: urls.length,
      successCount,
      failureCount: urls.length - successCount,
    });

    return results;
  }
}

// Singleton instance - lazily created on first access
let _tavilyExtractServiceInstance: TavilyExtractService | null = null;

/**
 * Get or create TavilyExtractService singleton instance
 * @returns Singleton TavilyExtractService instance
 */
export function getTavilyExtractService(): TavilyExtractService {
  if (!_tavilyExtractServiceInstance) {
    _tavilyExtractServiceInstance = new TavilyExtractService();
  }
  return _tavilyExtractServiceInstance;
}

// Export singleton for convenience
export const tavilyExtractService = getTavilyExtractService();
