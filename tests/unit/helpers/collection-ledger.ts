/**
 * #536: collection-ledger rows for the freshness guard's per-shard read, in tests.
 *
 * `healthyLedger()` is the 2026-12-06 shape: every expected shard (`SHARD_COUNTS`, 16) has one
 * `ok` row. `except` replaces named shards' status, or drops the row when the status is `null`.
 */

import { COLLECTOR_PARTS, SHARD_COUNTS } from "../../../lib/metrics-collectors/registry";
import type { LedgerShardRow } from "../../../lib/metrics-history/point-in-time";

export function healthyLedger(except: Record<string, string | null> = {}): LedgerShardRow[] {
  return COLLECTOR_PARTS.flatMap((collector) =>
    Array.from({ length: SHARD_COUNTS[collector] }, (_, shard) => {
      const key = `${collector}/${shard}`;
      const status = key in except ? except[key] : "ok";
      return status === null || status === undefined ? [] : [{ collector, shard, status }];
    }).flat()
  );
}
