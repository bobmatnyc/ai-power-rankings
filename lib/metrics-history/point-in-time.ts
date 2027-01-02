/**
 * Point-in-time metrics for ranking regeneration, and the freshness guard (#95 steps 4-5).
 *
 * Why: rankings scored from the live `tools.data` flat-line when collection stalls
 *   and cannot recompute a past month. Step 4 scores a period from the dated
 *   `tool_metrics_history` rows instead; step 5 flags a run whose newest history
 *   snapshot is older than the period it regenerates.
 * What: pure functions only, no DB and no clock. `foldHistoryRows` keeps, per tool and
 *   per collector key (`github`, `npm`, ...), the newest row's leaves. `applyMetricsHistorySnapshot`
 *   merges those leaves into each tool's `data.metrics` and counts every tool with no
 *   history (scored live) and every flagged leaf it skipped (live value kept), so no
 *   fallback is silent and no leaf is replaced by a non-number. `assessMetricsFreshness`
 *   turns the newest `collected_date` at or before the period into fresh / stale.
 *   `assessLedgerShards` (#536) turns the period's collection-ledger rows into a per-shard read.
 *   `freshnessModeFromEnv` maps the cron's opt-in env value to the blocking mode (#95 step 7).
 *   #610: the fold and the merge count an npm or vscode block only for the approved package.
 * Test: `tests/unit/point-in-time-metrics-95.test.ts`, `tests/unit/metrics-failed-not-zero-95.test.ts`,
 *   `tests/unit/package-allowlist-regression-610.test.ts`
 */

// #536: the shard counts the coverage check's ledger lines use, so both checks expect the same shards.
import { COLLECTOR_PARTS, type CollectorPart, NUMERIC_KEYS, SHARD_COUNTS } from "../metrics-collectors/registry";
import {
  blockPackageId,
  isListedHistoryBlock,
  PACKAGE_ALLOWLIST,
  PACKAGE_SOURCES,
  type PackageAllowList,
  type PackageSource,
} from "../metrics-collectors/package-allowlist";
// #95: the coverage check's part list, so both checks agree on what a part is.
import { CHECKED_PARTS } from "./check-report";

/** One `tool_metrics_history` row as the regen read returns it. */
export interface MetricsHistoryRow {
  toolId: string;
  /** #610: the row's `tool_slug`, the allow-list key; a row without one has no approved package. */
  toolSlug?: string;
  collectedDate: string; // YYYY-MM-DD
  /** `{ [part]: { [key]: { value, source, as_of, flags? } } }`, one top-level key per collector. */
  metrics: Record<string, unknown>;
}

/** A tool's point-in-time metrics: the newest leaves per collector key, at or before the period. */
export interface MetricsHistorySnapshot {
  metrics: Record<string, Record<string, unknown>>;
  /** Newest `collected_date` among the collector keys used. */
  collectedDate: string;
  /** `collected_date` of each collector key used. */
  parts: Record<string, string>;
}

/** What a point-in-time run used, returned on `RankingGenerationResult.pointInTime`. */
export interface PointInTimeReport {
  period: string;
  /** False when `metricsOverridePath` took precedence (#95 spec step 4: the file still wins). */
  applied: boolean;
  /** Tools scored from history (at least one collector key). */
  snapshotTools: number;
  /** Slugs of tools with no history row at or before the period, scored from live `tools.data`. */
  fallbackTools: string[];
  /** Leaves flagged `non_numeric` by the collector; the live value was kept for each. */
  skippedLeaves: number;
  reason: string | null;
}

/** Raised when the history read fails or cannot run; the run writes nothing (#95). */
export class MetricsHistoryReadError extends Error {
  constructor(
    public readonly period: string,
    reason: string,
    options?: { cause?: unknown }
  ) {
    super(`Point-in-time metrics for period ${period} could not be read: ${reason}`, options);
    this.name = "MetricsHistoryReadError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * #95: rows collected before this day may hold an npm downloads 0 that was a failed request; no
 * stored row says which. From this day on the collector leaves a failed figure out, so 0 is real.
 */
const NPM_ZERO_TRUSTED_FROM = "2027-01-01";

/** #95: a copy of one part's leaves, without npm downloads zeros older than NPM_ZERO_TRUSTED_FROM. */
function trustedLeaves(part: string, leaves: Record<string, unknown>, collectedDate: string): Record<string, unknown> {
  const kept = { ...leaves };
  if (part !== "npm" || collectedDate >= NPM_ZERO_TRUSTED_FROM) return kept;
  for (const key of ["downloads_last_month", "downloads_last_week"]) {
    const leaf = kept[key];
    if (isRecord(leaf) && leaf["value"] === 0) delete kept[key];
  }
  return kept;
}

function isPackageSource(part: string): part is PackageSource {
  return (PACKAGE_SOURCES as readonly string[]).includes(part);
}

/** #610: true when two blocks name the same package (VS Code ids case-insensitively). */
function samePackage(part: PackageSource, a: unknown, b: unknown): boolean {
  const idA = blockPackageId(part, a);
  const idB = blockPackageId(part, b);
  if (idA === undefined || idB === undefined) return false;
  return part === "vscode" ? idA.toLowerCase() === idB.toLowerCase() : idA === idB;
}

/**
 * PURE: per tool, the newest leaves of each collector key.
 *
 * Postcondition: for each tool and key, the value comes from the row with the greatest
 * `collectedDate` that carries that key, so a collector that missed the newest day keeps
 * its previous reading instead of falling back to live. #95: a numeric figure the newest row
 * lacks (its request failed) comes from the nearest older row with a usable one, so a failed
 * figure does not hide the last good value. A trusted stored value, 0 included, is
 * never replaced.
 * #610: an npm or vscode block that does not name the package `allowList` approves for the
 * row's `toolSlug` is dropped before the newest row is picked, so a newer unlisted block
 * never hides an older listed one. A figure is filled only from a row naming the same package.
 */
export function foldHistoryRows(
  rows: readonly MetricsHistoryRow[],
  allowList: PackageAllowList = PACKAGE_ALLOWLIST
): Map<string, MetricsHistorySnapshot> {
  const sorted = [...rows].sort((a, b) => (a.collectedDate < b.collectedDate ? 1 : a.collectedDate > b.collectedDate ? -1 : 0));
  const byTool = new Map<string, MetricsHistorySnapshot>();
  for (const row of sorted) {
    if (!isRecord(row.metrics)) continue;
    let snapshot = byTool.get(row.toolId);
    for (const [part, stored] of Object.entries(row.metrics)) {
      if (!isRecord(stored)) continue;
      // #610: gate before the newest block is chosen; unreviewed rows get no bypass.
      if (isPackageSource(part) && !isListedHistoryBlock(row, part, stored, allowList)) continue;
      const leaves = trustedLeaves(part, stored, row.collectedDate);
      const newer = snapshot?.parts[part] ? snapshot.metrics[part] : undefined;
      if (snapshot && newer) {
        // #610: never fill a figure from a row that named another package.
        if (isPackageSource(part) && !samePackage(part, newer, leaves)) continue;
        // #95: fill only absent figures.
        for (const key of NUMERIC_KEYS[part as CollectorPart] ?? []) {
          const leaf = leaves[key];
          if (!(key in newer) && isRecord(leaf) && typeof leaf["value"] === "number" && !leaf["flags"]) newer[key] = leaf;
        }
        continue;
      }
      if (!snapshot) {
        snapshot = { metrics: {}, collectedDate: row.collectedDate, parts: {} };
        byTool.set(row.toolId, snapshot);
      }
      snapshot.metrics[part] = leaves;
      snapshot.parts[part] = row.collectedDate;
    }
  }
  return byTool;
}

/** Drops flagged leaves (`flags` non-empty) from one collector key; returns the kept leaves and the drop count. */
function usableLeaves(leaves: Record<string, unknown>): { kept: Record<string, unknown>; skipped: number } {
  const kept: Record<string, unknown> = {};
  let skipped = 0;
  for (const [key, leaf] of Object.entries(leaves)) {
    if (!isRecord(leaf) || !("value" in leaf)) continue;
    if (Array.isArray(leaf["flags"]) && leaf["flags"].length > 0) {
      skipped++;
      continue;
    }
    kept[key] = leaf;
  }
  return { kept, skipped };
}

/** The minimal tool shape this module needs; `RankingSourceTool` satisfies it. */
export interface PointInTimeTool {
  id: string;
  slug: string;
  data: Record<string, unknown> | null;
}

/**
 * PURE: score-ready tools for a point-in-time run.
 *
 * `mergeLeaves` is the ranking service's `mergeOverrideLeaves` (one merge for the file
 * override and the history table, as the spec asks). A tool with a snapshot is cloned,
 * its leaves merged into `data.metrics`, and stamped `__pointInTime` with a provenance
 * block. A tool without one is returned by reference and named in `fallbackTools`.
 * Input tools are never mutated. #610: an npm or vscode block in `data.metrics` that names
 * another package than the history block is replaced whole, never merged field by field.
 */
export function applyMetricsHistorySnapshot<T extends PointInTimeTool>(
  sourceTools: readonly T[],
  history: ReadonlyMap<string, MetricsHistorySnapshot>,
  period: string,
  mergeLeaves: (target: Record<string, unknown>, override: Record<string, unknown>) => void
): { tools: T[]; report: PointInTimeReport } {
  const fallbackTools: string[] = [];
  let snapshotTools = 0;
  let skippedLeaves = 0;

  const tools = sourceTools.map((tool) => {
    const snapshot = history.get(tool.id);
    if (!snapshot) {
      // #95: no history at or before the period: score live, and say so.
      fallbackTools.push(tool.slug);
      return tool;
    }
    const cloned = structuredClone(tool);
    const data = (cloned.data ?? {}) as Record<string, unknown>;
    cloned.data = data;
    const metrics = isRecord(data["metrics"]) ? data["metrics"] : {};
    data["metrics"] = metrics;

    const override: Record<string, unknown> = {};
    for (const [part, leaves] of Object.entries(snapshot.metrics)) {
      const { kept, skipped } = usableLeaves(leaves);
      skippedLeaves += skipped;
      override[part] = kept;
      // #610: the stored block names another package (or none): replace it whole, so no
      // figure of another package survives next to the history figures.
      if (isPackageSource(part) && metrics[part] !== undefined && !samePackage(part, metrics[part], leaves)) delete metrics[part];
    }
    mergeLeaves(metrics, override);

    data["__pointInTime"] = true;
    data["__provenance"] = {
      period,
      source: "tool_metrics_history",
      collected_date: snapshot.collectedDate,
      parts: { ...snapshot.parts },
    };
    snapshotTools++;
    return cloned;
  });

  return {
    tools,
    report: { period, applied: true, snapshotTools, fallbackTools, skippedLeaves, reason: null },
  };
}

/**
 * `"off"` skips the guard; `"flag"` (the spec's phase-1 default) records stale state and never blocks.
 * `"require"` (#95 step 7, opt-in) refuses a history-scored run whose snapshot is stale or
 * unverifiable with `StaleMetricsError`, before any write.
 */
export type MetricsFreshnessMode = "off" | "flag" | "require";

export const METRICS_FRESHNESS_MODES: readonly MetricsFreshnessMode[] = ["off", "flag", "require"];

/**
 * #95 step 7: raised in `"require"` mode when a history-scored run's snapshot is stale or
 * could not be checked (`unknown`). The run writes nothing; `freshness` is the guard's finding.
 */
export class StaleMetricsError extends Error {
  constructor(public readonly freshness: MetricsFreshness) {
    super(
      `Metrics snapshot for period ${freshness.period} is ${freshness.status}: ${freshness.reason ?? "no reason recorded"}; refusing to write (require mode)`
    );
    this.name = "StaleMetricsError";
  }

  get period(): string {
    return this.freshness.period;
  }
}

/**
 * #95 step 7: the freshness mode a `RANKINGS_REQUIRE_FRESH_METRICS` value selects.
 *
 * Why: the cron route opts into the blocking mode through one env var; the service reads none.
 * What: unset, empty, `0` or `false` gives `undefined` (the caller passes no mode, so the
 *   service default `"flag"` runs unchanged); `1` or `true` gives `"require"`. Any other value
 *   throws, so a mistyped value fails the run instead of silently publishing in flag mode.
 * Test: `tests/unit/require-fresh-metrics-95.test.ts`
 */
export function freshnessModeFromEnv(raw: string | undefined): MetricsFreshnessMode | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "0" || value === "false") return undefined;
  if (value === "1" || value === "true") return "require";
  throw new Error(`RANKINGS_REQUIRE_FRESH_METRICS must be unset, "true", "1", "false" or "0"; got "${raw}"`);
}

export interface MetricsFreshness {
  mode: MetricsFreshnessMode;
  /**
   * `unknown`: the check could not run (read error, or no reader); never reported as fresh.
   * `not_applicable`: the run did not score from history, so history freshness says nothing about it (#95).
   */
  status: "off" | "not_applicable" | "fresh" | "stale" | "unknown";
  period: string;
  /** Newest `collected_date` at or before the period; null when there is none or the read failed. */
  latestCollectedDate: string | null;
  reason: string | null;
  /** #95: per expected part, its newest `collected_date` and whether that falls in the period; absent when not assessed. */
  parts?: Record<string, { latestCollectedDate: string; fresh: boolean }>;
  /** #536: the period's collection-ledger read per shard; absent when not assessed. */
  shards?: LedgerShardRead;
}

/** #536: one `metrics_collection_runs` row of the period, as the freshness guard reads it. */
export interface LedgerShardRow {
  collector: string;
  shard: number;
  status: string;
}

/** #536: expected shards (`SHARD_COUNTS`), how many have an `ok` ledger row, and each one that has none. */
export interface LedgerShardRead {
  expected: number;
  ok: number;
  /** e.g. `github shard 3/6 (failed)`, `npm shard 0/4 (no ledger row)`. */
  notOk: string[];
}

/**
 * PURE (#536): per expected shard, whether the period's ledger holds an `ok` run for it.
 *
 * Why: a part reads fresh when any of its shards wrote rows, so one failed shard's tools
 *   were scored from last month's rows with no warning until the next day's coverage check.
 * What: expected shards are `COLLECTOR_PARTS` x `0..SHARD_COUNTS[part]-1`, the coverage check's
 *   list; a checked part outside COLLECTOR_PARTS writes no ledger row and is not one. A shard is ok when any of its
 *   rows has status `ok` (a re-run later in the period counts). Otherwise it is named with its
 *   row statuses, or `no ledger row`. Rows of other collectors or shards are ignored. Throws on
 *   a row whose shard is not an integer, so the caller records `unknown`.
 * Test: `tests/unit/shard-freshness-536.test.ts`
 */
export function assessLedgerShards(rows: readonly LedgerShardRow[]): LedgerShardRead {
  const statuses = new Map<string, string[]>();
  for (const row of rows) {
    const shard = Number(row.shard);
    // #536: fail towards unknown, never count a row we cannot place.
    if (row.shard === null || !Number.isInteger(shard)) throw new Error(`ledger row for ${row.collector} has an unreadable shard`);
    const key = `${row.collector}/${shard}`;
    statuses.set(key, [...(statuses.get(key) ?? []), String(row.status)]);
  }
  let expected = 0;
  let ok = 0;
  const notOk: string[] = [];
  for (const part of COLLECTOR_PARTS) {
    const of = SHARD_COUNTS[part];
    for (let shard = 0; shard < of; shard++) {
      expected++;
      const seen = statuses.get(`${part}/${shard}`) ?? [];
      if (seen.includes("ok")) ok++;
      else notOk.push(`${part} shard ${shard}/${of} (${seen.length > 0 ? seen.join(", ") : "no ledger row"})`);
    }
  }
  return { expected, ok, notOk };
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * PURE (#95): per expected part, the newest `collected_date` in the fold.
 *
 * Expected part: a key the scheduled collectors write (`CHECKED_PARTS`, the coverage check's
 * list) that has at least one row at or before the period; a part with no history yet is
 * not expected, and other keys are ignored. Throws on an unreadable date, so the caller
 * records `unknown` instead of dropping the part.
 * Test: `tests/unit/per-part-freshness-95.test.ts`
 */
export function latestCollectedDateByPart(history: ReadonlyMap<string, MetricsHistorySnapshot>): Record<string, string> {
  const latest: Record<string, string> = {};
  for (const snapshot of history.values()) {
    for (const [part, date] of Object.entries(snapshot.parts)) {
      if (!(CHECKED_PARTS as readonly string[]).includes(part)) continue;
      // #95: fail towards unknown, never drop a part with a date we cannot compare.
      if (typeof date !== "string" || !ISO_DAY.test(date)) throw new Error(`part ${part} has an unreadable collected_date`);
      if (!latest[part] || date > latest[part]) latest[part] = date;
    }
  }
  return latest;
}

/**
 * PURE: fresh when the newest history snapshot at or before `period` was collected in
 * `period` itself and (#95) every expected part in `partDates` was too and (#536) every
 * expected shard in `shards` has an `ok` ledger run; stale when the newest snapshot is older,
 * when there is none, when any part is behind (a partial collection), or when a shard is not ok.
 */
export function assessMetricsFreshness(
  period: string,
  latestCollectedDate: string | null,
  partDates?: Readonly<Record<string, string>>,
  shards?: LedgerShardRead
): MetricsFreshness {
  // #95: report every expected part, so the run log and the cron body show which part is behind.
  const parts = partDates
    ? Object.fromEntries(
        Object.entries(partDates).map(([part, date]) => [part, { latestCollectedDate: date, fresh: date.slice(0, 7) === period }])
      )
    : undefined;
  const base = { mode: "flag" as const, period, latestCollectedDate, ...(parts ? { parts } : {}), ...(shards ? { shards } : {}) };
  if (latestCollectedDate === null) {
    return { ...base, status: "stale", reason: "no tool_metrics_history snapshot at or before the period" };
  }
  if (latestCollectedDate.slice(0, 7) !== period) {
    return { ...base, status: "stale", reason: `newest tool_metrics_history snapshot (${latestCollectedDate}) predates period ${period}` };
  }
  // #95: the newest row is in the period, but a part that did not collect is still scored from older rows.
  const behind = Object.entries(parts ?? {}).filter(([, part]) => !part.fresh);
  const reasons: string[] = [];
  if (behind.length > 0) {
    const named = behind.map(([part, { latestCollectedDate: date }]) => `${part} (${date})`).join(", ");
    reasons.push(`partial collection: parts behind period ${period}: ${named}`);
  }
  // #536: a part reads fresh when one of its shards wrote rows; a shard with no ok run is still stale.
  if (shards && shards.notOk.length > 0) {
    reasons.push(`collection ledger: ${shards.ok}/${shards.expected} shards ok in period ${period}; not ok: ${shards.notOk.join(", ")}`);
  }
  if (reasons.length > 0) return { ...base, status: "stale", reason: reasons.join("; ") };
  return { ...base, status: "fresh", reason: null };
}
