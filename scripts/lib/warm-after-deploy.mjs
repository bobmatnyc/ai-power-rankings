/**
 * Post-deploy cache warm: pure decisions and log formatting (#487).
 *
 * Why: each Production deploy purges the ISR cache, so the first visitor per page
 * pays a cold function, the Neon connect and the queries (2.5 s TTFB p75). One
 * request per page right after the deploy moves that cost off the visitor.
 * What: decides from a GitHub `deployment_status` payload whether the deploy is a
 * successful Production deploy, and warms the shared page list from
 * `lib/cache/warm-pages.mjs` (#499: the same list the after-purge warm uses),
 * formatting one GitHub log line per response. Nothing here throws on a failed request.
 * Test: `tests/unit/warm-after-deploy-487.test.ts`.
 */
import { formatWarmResult, isWarmed, warmUrls } from "../../lib/cache/warm-pages.mjs";

export { formatWarmResult, regionFromVercelId, warmTargets } from "../../lib/cache/warm-pages.mjs";

/**
 * True only for a successful Production deployment.
 *
 * vercel[bot] posts `environment: "Production"` (or "Production – <project>") and
 * leaves GitHub's `production_environment` false, so the name is the signal.
 * Preview deployments carry "Preview…" and are rejected.
 */
export function isProductionDeployment(event) {
  const status = event?.deployment_status;
  const deployment = event?.deployment;
  if (!status || status.state !== "success") return false;
  if (deployment?.production_environment === true) return true;
  const env = String(status.environment ?? deployment?.environment ?? "");
  return /^production(\s|$)/i.test(env);
}

/**
 * The log line to print for a warm result: a GitHub `::warning::` annotation unless
 * the page answered 2xx. #524: a 3xx (fetch does not follow redirects), 4xx or 5xx
 * means the page was not warmed, the same as a thrown request.
 */
export function warmLogLine(result) {
  const line = formatWarmResult(result);
  return isWarmed(result) ? line : `::warning::${line}`;
}

/**
 * Requests each URL once (at most `WARM_CONCURRENCY` in flight, started in order)
 * and returns one printable log line per URL, in input order. A thrown request or
 * a non-2xx response becomes a `::warning::` line; neither stops the other URLs.
 */
export async function warmAll(urls, fetchPage) {
  const results = await warmUrls(urls, fetchPage);
  return results.map(warmLogLine);
}
