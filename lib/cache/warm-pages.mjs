/**
 * Shared page-warm list and request helpers (#487, #499).
 *
 * Why: a cold ISR render costs about 1.4 s TTFB against 0.2 s for a cached page.
 * Two callers take that first render instead of a visitor: the post-deploy warm
 * (`scripts/warm-after-deploy.mjs`, run by GitHub Actions) and the warm after an
 * admin or cron cache purge (`lib/cache/warm-after-purge.ts`, run in the Vercel
 * function). Both must warm the same pages, so the list lives here once.
 * What: the warm path list (home and rankings in every locale), URL building,
 * one bounded GET per page, a bounded-concurrency runner and one log line per
 * result. Plain JS so the Node script imports it with no build step. Nothing
 * here throws on a failed request.
 * Test: `tests/unit/warm-after-deploy-487.test.ts`, `tests/unit/warm-after-purge-499.test.ts`.
 */

/**
 * One warm outcome: a response (`status`, `headers`) or a failed request (`error`).
 * @typedef {{ url: string, status?: number, headers?: Record<string, string>, ms: number, error?: string }} WarmResult
 */

/**
 * Locales to warm. Must equal `i18n.locales` in `i18n/config.ts` (a test checks);
 * this file cannot import that TS module because the deploy script runs as plain Node.
 */
export const WARM_LOCALES = ["en", "de", "fr", "it", "ja", "ko", "uk", "hr", "zh", "es"];

/** Page suffixes under each locale: the home page and the rankings page. */
export const WARM_PAGES = ["", "/rankings"];

/** Every warm path, English first: `/en`, `/en/rankings`, `/de`, ... (20 paths). */
export const WARM_PATHS = Object.freeze(WARM_LOCALES.flatMap((lang) => WARM_PAGES.map((page) => `/${lang}${page}`)));

/** Most requests in flight at once, so 20 paths never become 20 parallel renders. */
export const WARM_CONCURRENCY = 4;

/** Absolute URLs to warm, one per path, trailing slash stripped from `base`. */
export function warmTargets(base) {
  const origin = String(base).replace(/\/+$/, "");
  return WARM_PATHS.map((p) => `${origin}${p}`);
}

/**
 * Serving region from an `x-vercel-id` header such as `iad1::iad1::<id>`.
 * The last `::` segment is the request id; the region is the segment before it.
 */
export function regionFromVercelId(id) {
  if (!id) return "unknown";
  const parts = String(id).split("::");
  if (parts.length < 2) return "unknown";
  const region = parts[parts.length - 2];
  return /^[a-z]{3}\d$/.test(region) ? region : "unknown";
}

/**
 * One log line for a warm result; absent headers print `unknown`.
 * @param {WarmResult} result
 */
export function formatWarmResult({ url, status, headers = {}, ms, error }) {
  if (error !== undefined) return `WARM-FAILED ${url} error=${error} ms=${ms}`;
  const cache = headers["x-vercel-cache"] || "unknown";
  const age = headers["age"] || "unknown";
  const region = regionFromVercelId(headers["x-vercel-id"]);
  return `WARM ${url} status=${status} x-vercel-cache=${cache} age=${age} region=${region} ms=${ms}`;
}

/**
 * True when the page answered 2xx. #524: a 3xx, 4xx, 5xx or thrown request did not warm it.
 * @param {WarmResult} result
 */
export function isWarmed(result) {
  return result.error === undefined && result.status >= 200 && result.status < 300;
}

/**
 * GETs one page with a timeout and reads the body, so the render completes and
 * the response is cached. Never follows a redirect. Rejects on timeout or a
 * network error; the runner turns that into a result.
 * @param {string} url
 * @param {{ timeoutMs: number, userAgent: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ status: number, headers: Record<string, string>, ms: number }>}
 */
export async function fetchPage(url, { timeoutMs, userAgent, fetchImpl = fetch }) {
  const started = Date.now();
  const res = await fetchImpl(url, {
    redirect: "manual",
    // Inside Next the global fetch is patched; never store the page in the data cache.
    cache: "no-store",
    headers: { "user-agent": userAgent },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const headers = /** @type {Record<string, string>} */ ({});
  res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  await res.arrayBuffer();
  return { status: res.status, headers, ms: Date.now() - started };
}

/**
 * Requests each URL once with at most `concurrency` in flight, and returns one
 * result per URL in input order: `{ url, status, headers, ms }` or
 * `{ url, error, ms }`. A failed request never stops the others.
 */
export async function warmUrls(urls, fetchOne, { concurrency = WARM_CONCURRENCY } = {}) {
  const results = new Array(urls.length);
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const i = next++;
      const url = urls[i];
      const started = Date.now();
      try {
        results[i] = { url, ...(await fetchOne(url)) };
      } catch (err) {
        results[i] = { url, error: String(err), ms: Date.now() - started };
      }
    }
  }
  const workers = Math.max(1, Math.min(concurrency, urls.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
