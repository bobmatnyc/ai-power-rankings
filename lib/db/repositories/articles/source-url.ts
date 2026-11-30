/**
 * Article source-URL identity: the canonical form an article row stores, and the
 * typed error the insert path throws for a URL that already has a row.
 *
 * Why: #476 — the insert path stored `canonicalizeUrl(url)` and refused a repeat by
 * that form, while the pipeline's pre-score dedupe compared the raw candidate URL
 * exactly. A trailing-slash URL (every techcrunch.com article) therefore passed the
 * pre-score dedupe, cost an LLM analysis, and then failed the whole run at insert.
 * Both sides now share this module. It has no runtime dependencies, so the pipeline
 * can import it without loading the repository (and `next/cache`).
 */

const TRACKING_PARAMS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
];

/**
 * Why: one URL can reach the pipeline in several spellings (trailing slash,
 * tracking parameters, parameter order, letter case).
 * What: Drops one trailing path slash, sorts the query, removes the tracking
 * parameters, and lowercases the whole URL. An unparseable value is only lowercased.
 * Moved unchanged from articles-core.repository.ts (#476).
 * Test: `canonicalizeUrl` cases in tests/unit/ingestion-dup-insert-476.test.ts.
 */
export function canonicalizeUrl(url: string): string {
  try {
    const urlObj = new URL(url);

    // Remove trailing slash
    if (urlObj.pathname.endsWith("/")) {
      urlObj.pathname = urlObj.pathname.slice(0, -1);
    }

    // Sort query parameters for consistency
    urlObj.searchParams.sort();

    // Remove common tracking parameters
    TRACKING_PARAMS.forEach((param) => urlObj.searchParams.delete(param));

    // Convert to lowercase for consistency
    return urlObj.toString().toLowerCase();
  } catch {
    // If URL parsing fails, return lowercase original
    return url.toLowerCase();
  }
}

/** Stable code carried by {@link DuplicateSourceUrlError}. */
export const DUPLICATE_SOURCE_URL_CODE = "DUPLICATE_SOURCE_URL" as const;

/**
 * Why: #476 — the daily pipeline must tell "this URL already has a row" apart from
 * every other insert failure, without matching on message text. Only this condition
 * is downgraded to a `skipped_duplicate` outcome; any other error keeps failing.
 * What: Thrown by ArticlesCoreRepository.createArticle when a row with the same
 * source URL (raw or canonical) exists. The message is the pre-#476 text, so admin
 * routes that surface it are unchanged.
 * Test: tests/unit/ingestion-dup-insert-476.test.ts,
 * tests/unit/cron-daily-news-dup-insert-476.test.ts.
 */
export class DuplicateSourceUrlError extends Error {
  readonly code = DUPLICATE_SOURCE_URL_CODE;

  constructor(
    readonly sourceUrl: string,
    readonly existingArticleId: string
  ) {
    super(
      `Article with source URL "${sourceUrl}" already exists (ID: ${existingArticleId}). ` +
        "Duplicate prevention enforced."
    );
    this.name = "DuplicateSourceUrlError";
  }
}
