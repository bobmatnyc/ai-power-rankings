/**
 * Page-date check before assessment (#516).
 *
 * Why: the page's own date was read only at insert, after the quality LLM and the analysis
 * call. On 2026-12-19, 5 of the 6 candidates that passed quality were old vendor pages
 * (2025-08 to 2026-07) refused there.
 * What: Reads each candidate page's date with `probe`, drops those whose structured page date
 * is outside the freshness window, and stops once `cap` candidates are kept (a dropped page
 * frees its slot for the next). Bounded: `concurrency` probes at a time, none started after
 * `stopAfterMs`. Fail open: a probe that throws or says the page is unreadable keeps the
 * candidate (counted as `unreadable`); candidates left after the time budget are kept
 * unprobed (counted as `unprobed`). Nothing here calls a paid provider.
 * Test: `tests/unit/page-date-gate-516.test.ts`.
 */

import type { PageDateSignal } from "./page-published-date";
import { PAGE_DATE_UNAVAILABLE, stalePageDate } from "./page-published-date";

export const PAGE_DATE_GATE_BUDGET = { concurrency: 4, stopAfterMs: 40_000 } as const;

export interface PageDateGateResult<T> {
  kept: T[];
  stale: Array<{ item: T; pageDate: string }>;
  unreadable: number;
  unprobed: number;
}

export async function gateStalePages<T extends { url: string }>(
  candidates: readonly T[],
  options: {
    cap: number;
    windowDays: number;
    nowMs: number;
    probe: (url: string) => Promise<PageDateSignal>;
    concurrency?: number;
    stopAfterMs?: number;
    clock?: () => number;
  }
): Promise<PageDateGateResult<T>> {
  const {
    cap,
    windowDays,
    nowMs,
    probe,
    concurrency = PAGE_DATE_GATE_BUDGET.concurrency,
    stopAfterMs = PAGE_DATE_GATE_BUDGET.stopAfterMs,
    clock = Date.now,
  } = options;
  const startedMs = clock();
  const kept: T[] = [];
  const stale: PageDateGateResult<T>["stale"] = [];
  let unreadable = 0;
  let next = 0;
  while (next < candidates.length && kept.length < cap) {
    if (clock() - startedMs > stopAfterMs) break;
    const batch = candidates.slice(next, next + Math.min(concurrency, cap - kept.length));
    next += batch.length;
    const signals = await Promise.all(
      batch.map((item) =>
        probe(item.url).catch((): PageDateSignal => PAGE_DATE_UNAVAILABLE)
      )
    );
    batch.forEach((item, i) => {
      const staleDate = stalePageDate(signals[i], nowMs, windowDays);
      if (staleDate) stale.push({ item, pageDate: staleDate });
      else {
        if (signals[i] === PAGE_DATE_UNAVAILABLE) unreadable++;
        kept.push(item);
      }
    });
  }
  const rest = candidates.slice(next, next + Math.max(0, cap - kept.length));
  kept.push(...rest);
  return { kept, stale, unreadable, unprobed: rest.length };
}
