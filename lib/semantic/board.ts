/**
 * Snapshot and board reads behind the semantic API (ai-T25).
 *
 * Why: a semantic board must equal the conventional one (`/api/rankings?list=X`) row for
 *   row, so it is read through the same function (`boardViewFromSnapshot`), for the current
 *   snapshot or any other published one. Only per-list rows are snapshots; the legacy
 *   combined rows are not exposed (R13).
 * What: `snapshotOf()` maps a stored row to the snapshot record. `loadSnapshotBoard(id)`
 *   validates the id (400 `bad_snapshot_id`), reads the row (404 `snapshot_not_found` when it
 *   is absent or combined) and returns the board: entries in board order with board-view
 *   `rank`, stored `publishedRank`, exact `score`, and the stored factors per tool.
 *   `loadCurrentBoard(list)` does the same for a list's current row (null when none).
 *   `loadSnapshotList(list)` lists a list's rows newest first. Reads go through
 *   `unstable_cache` tagged `rankings` for 300 s (purged on publish by
 *   `invalidateRankingsCache`); a missing or failed read is never stored.
 * Test: `tests/unit/semantic-api-t25.test.ts`.
 */
import { unstable_cache } from "next/cache";
import { type RankingData, rankingsRepository } from "@/lib/db/repositories/rankings.repository";
import { boardViewFromSnapshot } from "@/lib/rankings/current-rankings";
import { RANKING_LISTS, type RankingList } from "@/lib/rankings/lists";
import type { Board } from "@/lib/semantic/compare-core";
import { SemanticError, snapshotNotFound } from "@/lib/semantic/errors";
import type { Entry, Factors, Snapshot } from "@/lib/semantic/schemas";
import { exactScore, factorsOf, publishedRank, tieRuleFor } from "@/lib/semantic/values";
import { rankingEntries } from "@/lib/tools/ranking-entry";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CACHE_SECONDS = 300;
const TAGS = ["rankings"];

const isRankingList = (value: unknown): value is RankingList => (RANKING_LISTS as readonly unknown[]).includes(value);
const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);

/** The stored set id with its `v` prefix: algorithm_version "8.1" is profile set "v8.1". */
export const profileSetOf = (algorithmVersion: string) => `v${algorithmVersion.trim().replace(/^v/i, "")}`;

export function snapshotOf(row: RankingData & { list: RankingList }, isCurrent = row.is_current): Snapshot {
  return {
    id: row.id,
    list: row.list,
    period: row.period,
    publishedAt: iso(row.published_at ?? row.created_at),
    isCurrent,
    profileSet: profileSetOf(row.algorithm_version || ""),
    algorithmVersion: row.algorithm_version,
    tieRule: tieRuleFor(row.algorithm_version || ""),
    supersedes: null,
    // R2: the engine build is not stored on the row; nothing is derived for it.
    engine: { recorded: false, note: "The scoring engine version is not stored per snapshot; profileSet names the weights." },
    storedEntryCount: rankingEntries(row.data).length,
  };
}

/** A cached board in JSON form (factors as an object, so the cache can store it). */
interface StoredBoard {
  snapshot: Snapshot;
  entries: Entry[];
  factors: Record<string, Factors>;
  metricRowCount: number;
}

async function boardOfRow(row: RankingData & { list: RankingList }): Promise<StoredBoard> {
  const { board, sources } = await boardViewFromSnapshot(row.list, row);
  const entries: Entry[] = [];
  const factors: Record<string, Factors> = {};
  board.rankings.forEach((r, i) => {
    const source = sources[i]!;
    // The stable id is the tools row UUID; the joined `tool.id` can be a JSONB id.
    const toolId = source.dbId ?? String(r.tool.id);
    const previousRank = typeof r.previousRank === "number" && r.previousRank > 0 ? r.previousRank : null;
    const rankChange = typeof r.rankChange === "number" ? r.rankChange : 0;
    const score = exactScore(source.entry);
    entries.push({
      toolId,
      slug: r.tool.slug,
      name: r.tool.name,
      rank: r.rank,
      publishedRank: publishedRank(source.entry),
      score,
      scoreStatus: score === null ? "missing" : "stored",
      tier: r.tier,
      movement: {
        previousRank,
        rankChange: previousRank === null ? 0 : rankChange,
        direction: previousRank === null ? "new" : rankChange > 0 ? "up" : rankChange < 0 ? "down" : "same",
      },
      reconstructed: source.entry["reconstructed"] === true,
    });
    factors[toolId] = factorsOf(source.entry);
  });
  return { snapshot: snapshotOf(row), entries, factors, metricRowCount: board.metricRowCount };
}

/** Thrown inside a cached read so `unstable_cache` stores nothing for a missing row. */
class NotStored extends Error {}

const cachedSnapshotBoard = unstable_cache(
  async (id: string): Promise<StoredBoard> => {
    const row = await rankingsRepository.findById(id);
    if (!row || !isRankingList(row.list)) throw new NotStored();
    return boardOfRow(row as RankingData & { list: RankingList });
  },
  ["semantic-snapshot-board", "v1"],
  { revalidate: CACHE_SECONDS, tags: TAGS }
);

const cachedCurrentBoard = unstable_cache(
  async (list: RankingList): Promise<StoredBoard> => {
    const row = await rankingsRepository.getCurrentRankings(list);
    if (!row) throw new NotStored();
    return boardOfRow({ ...row, list });
  },
  ["semantic-current-board", "v1"],
  { revalidate: CACHE_SECONDS, tags: TAGS }
);

const cachedSnapshotList = unstable_cache(
  async (list: RankingList): Promise<Snapshot[]> => {
    const rows = await rankingsRepository.findAllForList(list);
    if (rows.length === 0) throw new NotStored();
    return (
      rows
        .map((row) => snapshotOf({ ...row, list }))
        // Newest first: period desc, then publishedAt desc.
        .sort((a, b) => (a.period !== b.period ? (a.period < b.period ? 1 : -1) : (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "")))
    );
  },
  ["semantic-snapshot-list", "v1"],
  { revalidate: CACHE_SECONDS, tags: TAGS }
);

const toBoard = (stored: StoredBoard): Board & { metricRowCount: number } => ({
  snapshot: stored.snapshot,
  entries: stored.entries,
  factors: new Map(Object.entries(stored.factors)),
  metricRowCount: stored.metricRowCount,
});

export function assertSnapshotId(id: string): void {
  if (!UUID_RE.test(id)) throw new SemanticError("bad_snapshot_id", 400, "snapshot id must be a UUID", { id });
}

/** One published per-list snapshot's board. Throws 400 / 404 as described above. */
export async function loadSnapshotBoard(id: string): Promise<Board & { metricRowCount: number }> {
  assertSnapshotId(id);
  try {
    return toBoard(await cachedSnapshotBoard(id.toLowerCase()));
  } catch (error) {
    if (error instanceof NotStored) throw snapshotNotFound(id);
    throw error;
  }
}

/** The list's current snapshot board, or null when the list has no current row. */
export async function loadCurrentBoard(list: RankingList): Promise<(Board & { metricRowCount: number }) | null> {
  try {
    return toBoard(await cachedCurrentBoard(list));
  } catch (error) {
    if (error instanceof NotStored) return null;
    throw error;
  }
}

/** A list's snapshots, newest first; an empty read is returned, not cached. */
export async function loadSnapshotList(list: RankingList): Promise<Snapshot[]> {
  try {
    return await cachedSnapshotList(list);
  } catch (error) {
    if (error instanceof NotStored) return [];
    throw error;
  }
}
