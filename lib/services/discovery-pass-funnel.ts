/**
 * Per-pass discovery funnel (#516).
 *
 * Why: daily yield is 0-2 articles and nobody can tell which discovery pass
 * feeds the rejects. The `DISCOVERY_PASS` info lines are not kept in
 * production, where Vercel keeps only the warn-level Run summary, and they
 * carry the provider count alone.
 * What: Attributes every discovered result to the pass that returned it, then
 * counts each pipeline stage per pass. The counts live on `counts.passes`, so
 * the Run summary line carries them, and `snapshot()` hands a copy to the
 * persisted run_counts entry. Counts and group ids only: no title, URL, query
 * text or article text (#493).
 *
 * Attribution: each result object belongs to the one pass whose search created
 * it. Tavily merges the passes and keeps one object per URL (the recency entry
 * when the recency pass returned that URL), so a URL returned by two passes is
 * credited to the kept object's pass only; `results - discovered` is that
 * pass's overlap with the others. From `discovered` on, a candidate is matched
 * to its pass by URL. Not counted per pass: semantic duplicates, fetch outcomes
 * and the insert step, including the insert-time duplicate check that also
 * adds to the run-level `urlDuplicates`. Brave returns one merged list for its
 * two queries, so it is one `brave` pass with no group id.
 *
 * Fail-open: every public method catches its own error. The first error logs
 * one warn line (step and error class only), removes `counts.passes` so no
 * partial count is reported, and turns every later call into a no-op. The run
 * itself is never altered.
 * Test: `tests/unit/discovery-pass-funnel-516.test.ts`.
 */

import { loggers } from "@/lib/logger";
import type { DiscoveryPassName, DiscoveryPassReport } from "./discovery-pass-counts";

/** A candidate a stage list holds; only the URL is read. */
interface UrlItem {
  url: string;
}

/** Pipeline stages counted per pass, after `discovered`. Same names as IngestionRunCounts. */
export const PASS_STAGES = [
  "droppedIndexPage", // #537: index, archive or homepage result, dropped before any LLM call
  "droppedOffTopic", // #537, #516: outside the coding scope (any pass), dropped before any LLM call
  "vendorDomain", // #516: host is a vendor domain (A2 numerator)
  "namesTrackedTool", // #516: title or URL names a tracked tool
  "a2Denominator", // #516: candidates the coding-scope rule evaluated
  "stale",
  "staleBeforeAssessment", // #516: search-date gate plus page-date check
  "staleAtInsert", // #516: refused at insert, after the LLM calls
  "candidates",
  "urlDuplicates",
  "previouslyRejected",
  "assessed",
  "passed",
  "rejected",
] as const;
export type PassStage = (typeof PASS_STAGES)[number];

/** One pass's counts. Stage counts sum, over all passes, to the run-level count of the same name. */
export interface DiscoveryPassStats extends Record<PassStage, number> {
  /** Results the provider returned for the pass; null when the pass threw. */
  results: number | null;
  /** Tool query group id, `<index>/<group count>`. */
  queryGroup?: string;
  /** Vendor domain group id, `<index>/<group count>`. */
  domainGroup?: string;
  /** Results kept after the cross-pass URL merge, credited to this pass. */
  discovered: number;
}

/** `unattributed` holds candidates no pass claimed; it appears only when one exists. */
export type PassKey = DiscoveryPassName | "unattributed";
export type DiscoveryPassStatsByPass = Partial<Record<PassKey, DiscoveryPassStats>>;

export const PASS_FUNNEL_FAILED_MSG = "[AutomatedIngestion] Per-pass discovery counts unavailable";

function emptyStats(results: number | null): DiscoveryPassStats {
  return {
    results,
    discovered: 0,
    droppedIndexPage: 0, // #537
    droppedOffTopic: 0, // #537
    vendorDomain: 0, // #516
    namesTrackedTool: 0,
    a2Denominator: 0,
    stale: 0,
    staleBeforeAssessment: 0,
    staleAtInsert: 0,
    candidates: 0,
    urlDuplicates: 0,
    previouslyRejected: 0,
    assessed: 0,
    passed: 0,
    rejected: 0,
  };
}

export class DiscoveryPassFunnel {
  /** Which pass created each result object (identity, not URL). */
  private readonly passOfResult = new WeakMap<object, DiscoveryPassName>();
  /** URL to pass, fixed by `attribute()`; the first object with a URL wins. */
  private readonly passOfUrl = new Map<string, PassKey>();
  private failed = false;

  /** `counts.passes` is created on the first pass report and filled in place. */
  constructor(private readonly counts: { passes?: DiscoveryPassStatsByPass }) {}

  /** Records one pass's provider count, its group ids and which objects it returned. */
  notePass(pass: DiscoveryPassName, count: number | null, report: DiscoveryPassReport = {}): void {
    this.guard("pass", () => {
      const passes = (this.counts.passes ??= {});
      const existing = passes[pass];
      if (existing) {
        // A pass name reported twice (several supplementary queries) adds up.
        existing.results = count === null ? existing.results : (existing.results ?? 0) + count;
      } else {
        passes[pass] = {
          ...emptyStats(count),
          ...(report.queryGroup ? { queryGroup: report.queryGroup } : {}),
          ...(report.domainGroup ? { domainGroup: report.domainGroup } : {}),
        };
      }
      for (const result of report.results ?? []) {
        if (typeof result === "object" && result !== null && !this.passOfResult.has(result)) {
          this.passOfResult.set(result, pass);
        }
      }
    });
  }

  /**
   * Sets each pass's `discovered` from the merged result list and fixes the
   * URL-to-pass map the later stages read. Call once, after any URL rewrite.
   */
  attribute(results: readonly UrlItem[]): void {
    this.guard("discovered", () => {
      if (!this.counts.passes) return; // no pass reported: nothing to attribute to
      for (const result of results) {
        const pass: PassKey = this.passOfResult.get(result) ?? "unattributed";
        this.stats(pass).discovered++;
        if (!this.passOfUrl.has(result.url)) this.passOfUrl.set(result.url, pass);
      }
    });
  }

  /** Adds each item of one stage's list to its pass's count for that stage. */
  count(stage: PassStage, items: readonly UrlItem[]): void {
    this.guard(stage, () => {
      if (!this.counts.passes) return; // no pass reported: nothing to attribute to
      for (const item of items) {
        this.stats(this.passOfUrl.get(item.url) ?? "unattributed")[stage]++;
      }
    });
  }

  /**
   * #537: the pass `attribute()` credited this URL to, for the candidate_outcomes
   * entry. Undefined when no pass claimed it, before `attribute()`, or after a failure.
   */
  passOf(url: string): DiscoveryPassName | undefined {
    if (this.failed) return undefined;
    const pass = this.passOfUrl.get(url);
    return pass === undefined || pass === "unattributed" ? undefined : pass;
  }

  /** A JSON copy of the counts for the run row, or undefined when none exist or counting failed. */
  snapshot(): DiscoveryPassStatsByPass | undefined {
    let copy: DiscoveryPassStatsByPass | undefined;
    this.guard("snapshot", () => {
      if (this.counts.passes) copy = JSON.parse(JSON.stringify(this.counts.passes));
    });
    return this.failed ? undefined : copy;
  }

  private stats(pass: PassKey): DiscoveryPassStats {
    const passes = (this.counts.passes ??= {});
    return (passes[pass] ??= emptyStats(null));
  }

  private guard(step: string, fn: () => void): void {
    if (this.failed) return;
    try {
      fn();
    } catch (error) {
      this.failed = true;
      try {
        delete this.counts.passes;
        // The error class only: a message could quote a candidate URL (#493).
        loggers.api.warn(PASS_FUNNEL_FAILED_MSG, {
          step,
          error: error instanceof Error ? error.name : typeof error,
        });
      } catch {
        // Deliberately empty: a logging fault must not reach the run either.
      }
    }
  }
}
