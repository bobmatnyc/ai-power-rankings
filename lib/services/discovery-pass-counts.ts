/**
 * Per-pass discovery counts (#476).
 *
 * Why: the run summary held one discovered total, so nobody could tell which of
 * the recency, primary and vendor passes (or the Brave fallback) returned nothing.
 * Vercel keeps this project's runtime logs about an hour (Hobby plan, see the
 * 300 s maxDuration cap in app/api/cron/daily-news/route.ts), and the gap
 * detector reads the 06:00Z run at 09:00Z or later, so each count is logged AND
 * persisted in the run_counts entry.
 * What: the pass names, the persisted shape, the one log line format, and a
 * wrapper that reports one pass's result count (or its failure) to a listener.
 * No titles, URLs or slugs ever enter this data (#493).
 * Test: tests/unit/discovery-pass-counts-476.test.ts.
 */

export type DiscoveryPassName = "recency" | "primary" | "vendor" | "supplementary" | "brave" | "feed"; // #516: feed

/** Result count per pass that completed; a pass that did not run or failed is absent. */
export type DiscoveryPassCounts = Partial<Record<DiscoveryPassName, number>>;

/**
 * #516: rotation slot of a pass. `queryGroup` is the tool query group id and
 * `domainGroup` the vendor domain group id, each `<index>/<group count>`. Never
 * the query text.
 */
export interface DiscoveryPassGroups {
  queryGroup?: string;
  domainGroup?: string;
}

/**
 * #516: what a pass reports beyond its count. `results` is the array the pass
 * returned (absent when it threw); DiscoveryPassFunnel reads only object
 * identity from it, to attribute each result to its pass.
 */
export interface DiscoveryPassReport extends DiscoveryPassGroups {
  results?: readonly unknown[];
}

/** `count` is null when the pass threw. */
export type DiscoveryPassListener = (
  pass: DiscoveryPassName,
  count: number | null,
  report?: DiscoveryPassReport // #516
) => void;

/** The single log line per pass: `DISCOVERY_PASS pass=<name> count=<n>`. */
export function formatDiscoveryPassLine(pass: DiscoveryPassName, count: number | null): string {
  return count === null
    ? `DISCOVERY_PASS pass=${pass} count=n/a status=failed`
    : `DISCOVERY_PASS pass=${pass} count=${count}`;
}

/**
 * Why: every pass must report exactly once, whether it returns or throws.
 * What: Awaits `search`, reports its length (or null on a throw) to `listener`,
 * then returns the results or rethrows the original error unchanged. #516: the
 * report also carries `groups` and, on success, the results array itself.
 */
export async function countedPass<T>(
  pass: DiscoveryPassName,
  listener: DiscoveryPassListener | undefined,
  search: () => Promise<T[]>,
  groups: DiscoveryPassGroups = {} // #516: the pass's rotation slot
): Promise<T[]> {
  let results: T[];
  try {
    results = await search();
  } catch (error) {
    listener?.(pass, null, { ...groups });
    throw error;
  }
  listener?.(pass, results.length, { ...groups, results });
  return results;
}
