/**
 * Re-warm the public pages after a cache purge (#499).
 *
 * Why: an admin edit or cron purge marks the home and rankings pages stale in
 * every locale, and nothing requested them again, so the next visitor paid the
 * cold render (about 1.4 s TTFB against 0.2 s cached). The post-deploy warm
 * (#487) covers deploys only.
 * What: `schedulePurgeWarm()` registers one `after()` task in Production
 * (`VERCEL_ENV=production`). The task runs once the response has closed. It
 * waits a short settle, then GETs the shared path list from `warm-pages.mjs`
 * against `siteOrigin()` (8 s timeout each, 4 in flight). Next flushes the
 * queued purge in parallel with `after()` tasks, so a warm can still hit the
 * pre-purge entry. A `HIT` whose `age` is older than the purge is requested once
 * more after a delay. Every result is logged. Nothing here throws: a failed
 * warm never fails the purge or its route.
 * Test: `tests/unit/warm-after-purge-499.test.ts`.
 */
import { after } from "next/server";
import { siteOrigin } from "@/lib/site-origin";
import { fetchPage, formatWarmResult, isWarmed, warmTargets, warmUrls } from "./warm-pages.mjs";

/** Per-request timeout; 20 paths at 4 in flight stay under about 45 s even when every request times out. */
export const PURGE_WARM_TIMEOUT_MS = 8000;
/** Delay before the first warm request, so the purge flush usually lands first. */
export const PURGE_WARM_SETTLE_MS = 1000;
/** Delay before the one retry of a page answered from its pre-purge entry. */
export const PURGE_WARM_RETRY_DELAY_MS = 2000;

const USER_AGENT = "aipr-post-purge-warm";
const LOG_PREFIX = "[Cache Warm]";

export interface WarmResult {
  url: string;
  status?: number;
  headers?: Record<string, string>;
  ms: number;
  error?: string;
  /** Clock reading when the response arrived. */
  at?: number;
}

/** Seams for tests; production uses the defaults. */
export interface PurgeWarmDeps {
  env: string | undefined;
  origin: string;
  schedule: (task: () => Promise<void>) => void;
  fetchOne: (url: string, timeoutMs: number) => Promise<Omit<WarmResult, "url">>;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  info: (line: string) => void;
  warn: (line: string) => void;
}

function defaultDeps(): PurgeWarmDeps {
  return {
    env: process.env["VERCEL_ENV"],
    origin: siteOrigin(),
    schedule: (task) => after(task),
    fetchOne: (url, timeoutMs) => fetchPage(url, { timeoutMs, userAgent: USER_AGENT }),
    timeoutMs: PURGE_WARM_TIMEOUT_MS,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    info: (line) => console.info(`${LOG_PREFIX} ${line}`),
    warn: (line) => console.warn(`${LOG_PREFIX} ${line}`),
  };
}

/**
 * True when a 2xx `HIT` was cached before `purgedAt`: its `age` (whole seconds)
 * reaches back past the purge, with 1 s allowed for the rounding.
 */
export function predatesPurge(result: WarmResult, purgedAt: number): boolean {
  if (!isWarmed(result) || result.at === undefined) return false;
  if (result.headers?.["x-vercel-cache"] !== "HIT") return false;
  const ageSeconds = Number(result.headers?.["age"]);
  if (!Number.isFinite(ageSeconds)) return false;
  return ageSeconds * 1000 > result.at - purgedAt + 1000;
}

/**
 * Warms every path once, retries once each page answered from its pre-purge
 * entry, and logs one line per final result. Resolves with those lines; never rejects.
 */
export async function runPurgeWarm(source: string, purgedAt: number, deps: PurgeWarmDeps): Promise<string[]> {
  const lines: string[] = [];
  try {
    const fetchTimed = async (url: string) => {
      const res = await deps.fetchOne(url, deps.timeoutMs);
      return { ...res, at: deps.now() };
    };
    await deps.sleep(PURGE_WARM_SETTLE_MS);
    const results: WarmResult[] = await warmUrls(warmTargets(deps.origin), fetchTimed);

    const raced = results.filter((r) => predatesPurge(r, purgedAt));
    if (raced.length > 0) {
      await deps.sleep(PURGE_WARM_RETRY_DELAY_MS);
      const retried: WarmResult[] = await warmUrls(raced.map((r) => r.url), fetchTimed);
      const byUrl = new Map(retried.map((r) => [r.url, r]));
      results.forEach((r, i) => {
        const again = byUrl.get(r.url);
        if (again) results[i] = again;
      });
    }

    for (const result of results) {
      const stale = predatesPurge(result, purgedAt) ? " predates-purge" : "";
      const line = `${source} ${formatWarmResult(result)}${stale}`;
      lines.push(line);
      if (isWarmed(result) && !stale) deps.info(line);
      else deps.warn(line);
    }
  } catch (err) {
    const line = `${source} WARM-CRASHED error=${String(err)}`;
    lines.push(line);
    deps.warn(line);
  }
  return lines;
}

/**
 * Schedules the after-purge warm for the current request. Call it after the
 * purge's `revalidatePath`/`revalidateTag` calls. No-op outside Production.
 * Never throws: outside a request scope `after()` throws, which is logged and skipped.
 */
export function schedulePurgeWarm(source: string, overrides: Partial<PurgeWarmDeps> = {}): void {
  try {
    const deps = { ...defaultDeps(), ...overrides };
    if (deps.env !== "production") return;
    const purgedAt = deps.now();
    deps.schedule(async () => {
      await runPurgeWarm(source, purgedAt, deps);
    });
  } catch (err) {
    console.warn(`${LOG_PREFIX} ${source} warm not scheduled: ${String(err)}`);
  }
}
