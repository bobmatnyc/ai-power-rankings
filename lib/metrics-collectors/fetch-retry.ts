/**
 * Bounded retry for transient registry failures (#95).
 *
 * Why: the 2026-12-02 pypi shards failed 9 tools on a single non-404 error (timeouts or
 *   429s suspected), which put pypi coverage at 71% against its 90% floor. One transient
 *   blip should not cost a tool its monthly row.
 * What: `fetchWithRetry` makes up to `RETRY_MAX_ATTEMPTS` attempts, each with the usual
 *   per-fetch timeout joined to the caller's signal. It retries a thrown fetch (timeout,
 *   network error), HTTP 429 and 5xx; it returns any other response (2xx, 404, other 4xx)
 *   at once. The wait ends when the caller's signal aborts (the shard deadline); an aborted
 *   signal stops the retries and throws, so a retry never starts after the deadline. When the
 *   attempts run out it returns the last transient response or rethrows the last fetch error.
 *   #612: the wait before a retry is the backoff (500 ms then 1000 ms; a caller can ask for a
 *   longer one after a 429) or the `Retry-After` the response gives, whichever is longer, so a
 *   retry never comes sooner than the server asked. A `Retry-After` above `RETRY_AFTER_CAP_MS`
 *   is not waited out and not retried early: the response is returned at once.
 * Test: `tests/unit/metrics-transient-retry-95.test.ts`, `tests/unit/pypi-rate-limit-612.test.ts`
 */

import { abortableSleep, fetchSignal } from "./fetch-signal";

/** #95: attempts per request, the first included. */
export const RETRY_MAX_ATTEMPTS = 3;
/** #95: backoff before retry n (1-based) is BASE * 2^(n-1): 500 ms, 1000 ms. */
export const RETRY_BASE_DELAY_MS = 500;
/**
 * #612: the longest `Retry-After` waited out before one retry. 60 s fits one wait inside the
 * 270 s shard deadline with the shard's other tools; the deadline still ends any wait.
 */
export const RETRY_AFTER_CAP_MS = 60_000;

/** #612: per-caller retry policy. */
export interface RetryPolicy {
  /** Backoff base after an HTTP 429, when longer than `RETRY_BASE_DELAY_MS`; retry n waits BASE * 2^(n-1). */
  rateLimitBaseDelayMs?: number;
}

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
  retryStatus: (status: number) => boolean = isTransientStatus,
  policy: RetryPolicy = {}
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let waitMs: number;
    let reason: string;
    try {
      const response = await fetch(url, { ...init, signal: fetchSignal(signal) });
      if (!retryStatus(response.status) || attempt >= RETRY_MAX_ATTEMPTS) return response;
      const asked = retryAfterMs(response.headers.get("retry-after"));
      // #612: a server that asks for more than the cap gets no early retry; the caller fails the request.
      if (asked !== null && asked > RETRY_AFTER_CAP_MS) {
        console.log(`   Not retrying ${url}: HTTP ${response.status} asks to wait ${asked} ms, over the ${RETRY_AFTER_CAP_MS} ms cap`);
        return response;
      }
      const base = response.status === 429 ? Math.max(RETRY_BASE_DELAY_MS, policy.rateLimitBaseDelayMs ?? 0) : RETRY_BASE_DELAY_MS;
      // #612: never sooner than the server asked; a Retry-After of 0 or 1 s no longer shortens the backoff.
      waitMs = Math.max(asked ?? 0, base * 2 ** (attempt - 1));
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
    console.log(`   Retrying ${url} in ${waitMs} ms (attempt ${attempt + 1}/${RETRY_MAX_ATTEMPTS}) after ${reason}`);
    if (signal?.aborted) throw abortError(signal);
    await abortableSleep(waitMs, signal);
    if (signal?.aborted) throw abortError(signal);
  }
}
