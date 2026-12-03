/**
 * Post-deploy cache warm: pure decisions and log formatting (#487).
 *
 * Why: each Production deploy purges the ISR cache, so the first visitor per page
 * pays a cold function, the Neon connect and the queries (2.5 s TTFB p75). One
 * request per page right after the deploy moves that cost off the visitor.
 * What: decides from a GitHub `deployment_status` payload whether the deploy is a
 * successful Production deploy, lists the pages to warm, warms them in order and
 * formats one log line per response. Nothing here throws on a failed request.
 * Test: `tests/unit/warm-after-deploy-487.test.ts`.
 */

/** Pages to warm, relative to the production origin. */
const WARM_PATHS = ["/en", "/en/rankings"];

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

/** Absolute URLs to warm, one per page. */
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

/** One log line for a warm result; absent headers print `unknown`. */
export function formatWarmResult({ url, status, headers = {}, ms, error }) {
  if (error !== undefined) return `WARM-FAILED ${url} error=${error} ms=${ms}`;
  const cache = headers["x-vercel-cache"] || "unknown";
  const age = headers["age"] || "unknown";
  const region = regionFromVercelId(headers["x-vercel-id"]);
  return `WARM ${url} status=${status} x-vercel-cache=${cache} age=${age} region=${region} ms=${ms}`;
}

/**
 * The log line to print for a warm result: a GitHub `::warning::` annotation unless
 * the page answered 2xx. #524: a 3xx (fetch does not follow redirects), 4xx or 5xx
 * means the page was not warmed, the same as a thrown request.
 */
export function warmLogLine(result) {
  const line = formatWarmResult(result);
  const warmed = result.error === undefined && result.status >= 200 && result.status < 300;
  return warmed ? line : `::warning::${line}`;
}

/**
 * Requests each URL once, in order, and returns one printable log line per URL.
 * A thrown request or a non-2xx response becomes a `::warning::` line; neither
 * stops the next URL.
 */
export async function warmAll(urls, fetchPage) {
  const lines = [];
  for (const url of urls) {
    const started = Date.now();
    try {
      const res = await fetchPage(url);
      lines.push(warmLogLine({ url, ...res }));
    } catch (err) {
      lines.push(warmLogLine({ url, error: String(err), ms: Date.now() - started }));
    }
  }
  return lines;
}
