/**
 * Short-lived cache of article page HTML, read once (#516).
 *
 * Why: the page-date check before assessment fetches each candidate page; the insert path
 * (`ContentExtractor`) then fetched the same page again for its text or its date.
 * What: `put` stores a page under its URL; `take` returns it once and removes it, so a page
 * is never served twice. Bounded: at most MAX_ENTRIES pages, MAX_CHARS each, and each lives
 * TTL_MS. An oversized page is not stored, which only costs the second fetch.
 * Test: `tests/unit/page-date-gate-516.test.ts`.
 */

const MAX_ENTRIES = 40;
const MAX_CHARS = 1_500_000;
const TTL_MS = 10 * 60 * 1000;

export class PageHtmlCache {
  private readonly pages = new Map<string, { html: string; storedAtMs: number }>();

  put(url: string, html: string, nowMs: number = Date.now()): void {
    if (html.length > MAX_CHARS) return;
    this.pages.delete(url);
    this.pages.set(url, { html, storedAtMs: nowMs });
    while (this.pages.size > MAX_ENTRIES) {
      const oldest = this.pages.keys().next().value;
      if (oldest === undefined) break;
      this.pages.delete(oldest);
    }
  }

  take(url: string, nowMs: number = Date.now()): string | undefined {
    const entry = this.pages.get(url);
    if (!entry) return undefined;
    this.pages.delete(url);
    return nowMs - entry.storedAtMs <= TTL_MS ? entry.html : undefined;
  }

  get size(): number {
    return this.pages.size;
  }
}

/** The process-wide cache the page-date probe writes and the content extractor reads. */
export const pageHtmlCache = new PageHtmlCache();
