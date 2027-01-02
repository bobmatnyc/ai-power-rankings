/**
 * One collector shard of the monthly metrics-history collection (#95).
 *
 * Why: a whole collector does not fit in one 300 s cron invocation, so each
 *   collector is split into shards, one invocation each. A shard must record
 *   what it reached, stop before Vercel kills it, and leave other shards alone.
 * What: picks the tools whose `shardOf(slug, of)` is this shard, collects each
 *   with the part's adapter, and upserts one history row per found tool. It
 *   stops starting tools at the deadline (270 s) and counts the rest as
 *   `skipped_timeout`; the deadline also aborts in-flight fetches, so a tool
 *   whose collect returns after it is `skipped_timeout` and writes no row. A store
 *   throw is fatal: the shard is `failed` and the unreached tools count as
 *   failed, so recorded + not_found + failed + skipped_timeout = attempted
 *   always holds. The result is then written to the ledger; a ledger throw
 *   is reported, not hidden. It writes no other table.
 *   #95: an adapter whose `degraded()` gives a reason (github without its token) ends
 *   `partial` with that reason in `error`, even when every tool was recorded.
 *   #95: a found tool with a figure whose request failed (`missing`) is recorded without that
 *   figure and counted `flagged`, and `error` counts the figures. The shard ends `partial`
 *   unless every failed figure is in `UNSCORED_FIGURES`.
 *   #612: each failed tool is kept in `failures` (slug, HTTP status when the error names one, a
 *   reason with token-shaped text removed) for the route's log and response; the ledger `error`
 *   gets only the count per status, no tool name. `shardAnswersOk` is the route's 200 rule.
 * Test: `tests/unit/metrics-collect-shard-95.test.ts`, `tests/unit/metrics-failed-not-zero-95.test.ts`,
 *   `tests/unit/pypi-rate-limit-612.test.ts`
 */

import {
  type CollectorAdapter,
  type CollectorPart,
  type CollectorTool,
  NUMERIC_KEYS,
  PART_SOURCES,
} from "../metrics-collectors/registry";

export const SHARD_DEADLINE_MS = 270_000;

/** #95: `part.key` figures scoring never reads; a failed one is reported but leaves the shard's status alone. */
const UNSCORED_FIGURES: ReadonlySet<string> = new Set(["npm.downloads_last_week"]);

export interface MetricLeaf {
  value: unknown;
  source: string;
  as_of: string;
  flags?: string[];
}

export interface HistoryRow {
  toolId: string;
  toolSlug: string;
  collectedDate: string;
  period: string;
  /** `{ [part]: { [key]: MetricLeaf } }` — one top-level key per collector. */
  metrics: Record<string, Record<string, MetricLeaf>>;
}

export interface ShardCounts {
  attempted: number;
  recorded: number;
  /** Subset of `recorded`: rows with at least one `non_numeric` leaf or (#95) a figure whose request failed. */
  flagged: number;
  not_found: number;
  failed: number;
  skipped_timeout: number;
}

export type ShardStatus = "ok" | "partial" | "failed";

/** #612: one tool whose collect threw. Names the tool, so it goes to the log, never the ledger. */
export interface ToolFailure {
  slug: string;
  /** The HTTP status the error message names, or null (timeout, network error, bad body). */
  httpStatus: number | null;
  reason: string;
}

export interface ShardResult {
  part: CollectorPart;
  shard: number;
  of: number;
  collectedDate: string;
  period: string;
  status: ShardStatus;
  counts: ShardCounts;
  error: string | null;
  /** #612: every failed tool, in shard order. */
  failures: ToolFailure[];
  /**
   * #612: the shard is `partial` only because some tools failed: every tool was reached, no
   * scored figure is missing and the adapter ran in full.
   */
  toolFailuresOnly: boolean;
  startedAt: Date;
  finishedAt: Date;
}

/** The only persistence a shard uses. `listTools` reads; the other two write history tables only. */
export interface MetricsHistoryStore {
  listTools(): Promise<CollectorTool[]>;
  upsertMetrics(row: HistoryRow): Promise<void>;
  recordRun(result: ShardResult): Promise<void>;
}

export interface ShardRequest {
  part: CollectorPart;
  shard: number;
  of: number;
}

export interface ShardDeps {
  store: MetricsHistoryStore;
  createAdapter: (signal: AbortSignal) => CollectorAdapter;
  /** Epoch ms clock; the deadline and `collected_date` are taken from it. */
  now?: () => number;
  deadlineMs?: number;
}

export interface ShardOutcome {
  result: ShardResult;
  /** null when the ledger row was written. */
  ledgerError: string | null;
}

/** Stable shard index: FNV-1a of the slug, mod `of`. Adding a tool moves no other tool. */
export function shardOf(slug: string, of: number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) {
    hash ^= slug.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % of;
}

/** `collected_date` (UTC invocation day) and `period` (YYYY-MM) for an epoch-ms instant. */
export function collectionDay(epochMs: number): { collectedDate: string; period: string } {
  const collectedDate = new Date(epochMs).toISOString().slice(0, 10);
  return { collectedDate, period: collectedDate.slice(0, 7) };
}

/** Wraps each raw metric in a leaf; a numeric key holding a non-number keeps its value and gets `non_numeric`. */
export function buildLeaves(
  part: CollectorPart,
  raw: Record<string, unknown>,
  asOf: string
): { leaves: Record<string, MetricLeaf>; flagged: boolean } {
  const numeric = new Set(NUMERIC_KEYS[part]);
  const leaves: Record<string, MetricLeaf> = {};
  let flagged = false;
  for (const [key, value] of Object.entries(raw)) {
    const leaf: MetricLeaf = { value, source: PART_SOURCES[part], as_of: asOf };
    if (numeric.has(key) && !(typeof value === "number" && Number.isFinite(value))) {
      leaf.flags = ["non_numeric"];
      flagged = true;
    }
    leaves[key] = leaf;
  }
  return { leaves, flagged };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** #612: token-shaped text (GitHub tokens, a bearer value, a URL credential) never reaches a log. */
const SECRET_SHAPES = /gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|Bearer\s+\S+|\/\/[^/\s:@]+:[^/\s@]+@/g;

/** #612: a failed tool for the log: its slug, the HTTP status its error names, and a short reason. */
export function toolFailure(slug: string, error: unknown): ToolFailure {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const reason = text.replace(SECRET_SHAPES, "[redacted]").slice(0, 200);
  const status = /\b([45]\d\d)\b/.exec(reason);
  return { slug, httpStatus: status ? Number(status[1]) : null, reason };
}

/**
 * #612: whether the cron route answers 200. An `ok` shard does; a `partial` shard does when its
 * only shortfall is failed tools and they do not outnumber the recorded ones, so one rate-limited
 * tool does not fail the run, while a collector that fails most of its matches still answers 500.
 * The ledger status is unchanged, so the freshness check still names the shard.
 */
export function shardAnswersOk(result: ShardResult): boolean {
  if (result.status === "ok") return true;
  return result.status === "partial" && result.toolFailuresOnly && result.counts.failed <= result.counts.recorded;
}

/** Runs one shard and writes its ledger row. Never throws. */
export async function runMetricsShard(request: ShardRequest, deps: ShardDeps): Promise<ShardOutcome> {
  const now = deps.now ?? Date.now;
  const deadlineMs = deps.deadlineMs ?? SHARD_DEADLINE_MS;
  const startMs = now();
  const deadline = startMs + deadlineMs;
  const { collectedDate, period } = collectionDay(startMs);
  const counts: ShardCounts = { attempted: 0, recorded: 0, flagged: 0, not_found: 0, failed: 0, skipped_timeout: 0 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("shard deadline reached")), deadlineMs);
  const pastDeadline = () => controller.signal.aborted || now() >= deadline;

  let status: ShardStatus = "ok";
  let error: string | null = null;
  let done = 0;
  const failures: ToolFailure[] = [];
  // #612: any shortfall other than failed tools; a partial shard with none is toolFailuresOnly.
  let otherShortfall = false;
  // #95: per figure, how many recorded rows lack it because its request failed.
  const missing = new Map<string, number>();

  try {
    const adapter = deps.createAdapter(controller.signal);
    const members = (await deps.store.listTools())
      .filter((tool) => shardOf(tool.slug, request.of) === request.shard)
      .sort((a, b) => a.slug.localeCompare(b.slug));
    counts.attempted = members.length;
    await adapter.init();

    for (const tool of members) {
      if (pastDeadline()) {
        // #95: add, never assign, so a tool already counted skipped in the loop is kept.
        counts.skipped_timeout += members.length - done;
        break;
      }
      let outcome;
      try {
        outcome = await adapter.collect(tool);
      } catch (collectError) {
        outcome = { kind: "failed" as const, error: message(collectError) };
        // #612: keep the tool and why; the count alone left the 2027-01-01 pypi 500s without a cause.
        failures.push(toolFailure(tool.slug, collectError));
      }

      if (outcome.kind === "skipped_budget") {
        // #95: the request budget cannot cover this tool. Stop fetching; this tool and every
        // unreached one count as skipped (stored in skipped_timeout, the only skip column), the
        // shard is partial, and the reason goes to the ledger `error` column.
        counts.skipped_timeout += members.length - done;
        error = outcome.reason;
        break;
      }

      if (pastDeadline()) {
        // #95: the deadline aborted this tool's fetches, so no result after it is trusted:
        // write no row.
        counts.skipped_timeout++;
      } else if (outcome.kind === "found") {
        const { leaves, flagged } = buildLeaves(request.part, outcome.metrics, new Date(now()).toISOString());
        // A store throw propagates: the shard fails rather than reporting a row it did not write.
        await deps.store.upsertMetrics({
          toolId: tool.id,
          toolSlug: tool.slug,
          collectedDate,
          period,
          metrics: { [request.part]: leaves },
        });
        counts.recorded++;
        const failedFigures = outcome.missing ?? [];
        if (flagged || failedFigures.length > 0) counts.flagged++;
        for (const key of failedFigures) missing.set(key, (missing.get(key) ?? 0) + 1);
      } else if (outcome.kind === "not_found") {
        counts.not_found++;
      } else {
        counts.failed++;
        if (!failures.some((f) => f.slug === tool.slug)) failures.push(toolFailure(tool.slug, new Error(outcome.error)));
      }
      done++;

      const noRequest = outcome.kind === "not_found" && outcome.noRequest === true;
      if (done < members.length && !noRequest) await adapter.pause(controller.signal);
    }

    if (counts.failed > 0 || counts.skipped_timeout > 0) status = "partial";
    if (counts.skipped_timeout > 0) otherShortfall = true;
    // #95: a failed figure is visible in the ledger and response: keys and counts, no tool name.
    if (missing.size > 0) {
      // #95: a failed weekly figure alone does not make the shard partial.
      if ([...missing.keys()].some((key) => !UNSCORED_FIGURES.has(`${request.part}.${key}`))) {
        status = "partial";
        otherShortfall = true;
      }
      error = `failed requests, figure not stored: ${[...missing].map(([key, n]) => `${request.part}.${key}=${n}`).join(", ")}`;
    }
    if (failures.length > 0) {
      // #612: counts per HTTP status only; the ledger is read in a public log, so no tool name.
      const byStatus = new Map<string, number>();
      for (const f of failures) {
        const key = f.httpStatus === null ? "no status" : `HTTP ${f.httpStatus}`;
        byStatus.set(key, (byStatus.get(key) ?? 0) + 1);
      }
      const line = `failed tools: ${failures.length} (${[...byStatus].map(([key, n]) => `${key}=${n}`).join(", ")})`;
      error = error === null ? line : `${error}; ${line}`;
    }
    // #95: a degraded run (github without its token) keeps its rows but is never `ok`.
    const degraded = adapter.degraded?.() ?? null;
    if (degraded !== null) {
      status = "partial";
      otherShortfall = true;
      error = error === null ? degraded : `${error}; ${degraded}`;
    }
  } catch (fatal) {
    status = "failed";
    otherShortfall = true;
    error = message(fatal);
    counts.failed += counts.attempted - (counts.recorded + counts.not_found + counts.failed + counts.skipped_timeout);
  } finally {
    clearTimeout(timer);
  }

  const result: ShardResult = {
    ...request,
    collectedDate,
    period,
    status,
    counts,
    error,
    failures,
    toolFailuresOnly: status === "partial" && !otherShortfall && counts.failed > 0,
    startedAt: new Date(startMs),
    finishedAt: new Date(now()),
  };

  let ledgerError: string | null = null;
  try {
    await deps.store.recordRun(result);
  } catch (ledgerFailure) {
    ledgerError = message(ledgerFailure);
  }
  return { result, ledgerError };
}
