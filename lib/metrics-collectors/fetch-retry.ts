/**
 * Bounded retry for transient registry failures (#95).
 *
 * Why: the 2026-12-02 pypi shards failed 9 tools on a single non-404 error (timeouts or
 *   429s suspected), which put pypi coverage at 71% against its 90% floor. One transient
 *   blip should not cost a tool its monthly row.
 * What: `fetchWithRetry` makes up to `RETRY_MAX_ATTEMPTS` attempts, each with the usual
 *   per-fetch timeout joined to the caller's signal. It retries a thrown fetch (timeout,
 *   network error), HTTP 429 and 5xx; it returns any other response (2xx, 404, other 4xx)
 *   at once. The wait before a retry is `Retry-After` when the response gives one, else
 *   500 ms then 1000 ms, and never more than `RETRY_AFTER_CAP_MS`. The wait ends when the
 *   caller's signal aborts (the shard deadline); an aborted signal stops the retries and
 *   throws, so a retry never starts after the deadline. When the attempts run out it
 *   returns the last transient response or rethrows the last fetch error.
 * Test: `tests/unit/metrics-transient-retry-95.test.ts`
 */

import { abortableSleep, fetchSignal } from "./fetch-signal";

/** #95: attempts per request, the first included. */
export const RETRY_MAX_ATTEMPTS = 3;
/** #95: backoff before retry n (1-based) is BASE * 2^(n-1): 500 ms, 1000 ms. */
export const RETRY_BASE_DELAY_MS = 500;
/** #95: the longest wait before one retry, `Retry-After` included. */
export const RETRY_AFTER_CAP_MS = 5_000;

/** #95: statuses worth another attempt. A 404 and every other 4xx are answers, not blips. */
export function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** #95: a `Retry-After` header (delta-seconds or HTTP-date) in ms; null when absent or unreadable. */
export function retryAfterMs(header: string | null, nowMs: number = Date.now()): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("aborted");
}

/**
 * `fetch(url)` with the per-fetch timeout and up to RETRY_MAX_ATTEMPTS attempts on a transient failure.
 * #95: `init` carries a POST body or headers; `retryStatus` narrows which statuses are retried.
 */
export async function fetchWithRetry(
  url: string,
  signal?: AbortSignal,
  init?: Omit<RequestInit, "signal">,
  retryStatus: (status: number) => boolean = isTransientStatus
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let waitMs: number;
    let reason: string;
    try {
      const response = await fetch(url, { ...init, signal: fetchSignal(signal) });
      if (!retryStatus(response.status) || attempt >= RETRY_MAX_ATTEMPTS) return response;
      waitMs = retryAfterMs(response.headers.get("retry-after")) ?? RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      reason = `HTTP ${response.status}`;
      // Release the unread body so the connection is reusable.
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      // The caller's signal (the shard deadline) aborted: stop, never retry past it.
      if (signal?.aborted || attempt >= RETRY_MAX_ATTEMPTS) throw error;
      waitMs = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      // #95: the class only; a github error message could echo the request's token.
      reason = error instanceof Error ? error.name : "a non-Error throw";
    }
    waitMs = Math.min(waitMs, RETRY_AFTER_CAP_MS);
    console.log(`   Retrying ${url} in ${waitMs} ms (attempt ${attempt + 1}/${RETRY_MAX_ATTEMPTS}) after ${reason}`);
    if (signal?.aborted) throw abortError(signal);
    await abortableSleep(waitMs, signal);
    if (signal?.aborted) throw abortError(signal);
  }
}
