/**
 * Semantic API v1 list and snapshot operations: `list_boards`, `list_snapshots`,
 * `get_current_snapshot` (ai-T25).
 *
 * Why: a caller must first learn which lists exist, which snapshot is current, and which
 *   snapshots it can compare, before it reads a board; "latest" is resolved once and its id
 *   carried through every later call.
 * What: `listBoards()` reports each list's meta (`rankingListMeta`, the D53/D54/D63 rules the
 *   site uses), visibility (`isRankingListVisible`, R8: a hidden list is still served) and its
 *   current snapshot. `listSnapshots()` pages a list's per-list snapshots newest first,
 *   optionally one period. `currentSnapshot()` is the list's current snapshot, or 404
 *   `no_current_snapshot`.
 * Test: `tests/unit/semantic-api-t25.test.ts`.
 */
import { isRankingListVisible } from "@/lib/rankings/model-page-visibility";
import { RANKING_LISTS, rankingListMeta, type RankingList } from "@/lib/rankings/lists";
import { loadCheckedInScoringProfiles } from "@/lib/scoring-profiles";
import { loadCurrentBoard, loadSnapshotList } from "@/lib/semantic/board";
import { SemanticError } from "@/lib/semantic/errors";
import { semanticLinks } from "@/lib/semantic/links";
import type { Snapshot } from "@/lib/semantic/schemas";
import { pageOf } from "@/lib/semantic/tokens";

/** The provisional note of `list`'s profile in the snapshot's set, when that profile is provisional. */
function provisionalNote(snapshot: Snapshot | null, list: RankingList): string | null {
  if (!snapshot) return null;
  const profile = loadCheckedInScoringProfiles().profileSets[snapshot.profileSet]?.profiles[list];
  return profile?.provisional ?? null;
}

export async function listBoards() {
  const items = await Promise.all(
    RANKING_LISTS.map(async (list) => {
      const board = await loadCurrentBoard(list);
      const entryCount = board?.entries.length ?? 0;
      const meta = rankingListMeta(list, entryCount, board?.metricRowCount ?? 0);
      const snapshot = board?.snapshot ?? null;
      return {
        list,
        slug: meta.slug,
        path: meta.path,
        toolKind: list,
        entryCount,
        indexable: meta.indexable,
        tierScheme: meta.tier_scheme,
        provisional: { value: meta.provisional_note, note: meta.provisional_note ? provisionalNote(snapshot, list) : null },
        metricsPending: meta.metrics_pending_note,
        // R8 (D6e): the site may hide a list's page; this API still serves the list.
        visible: await isRankingListVisible(list),
        currentSnapshot: snapshot,
        links: { ...semanticLinks.list(list), ...(snapshot ? semanticLinks.snapshot(snapshot.id) : {}) },
      };
    })
  );
  return { items };
}

export async function listSnapshots(input: { list: RankingList; period?: string; limit: number; query: Record<string, string> }) {
  const all = await loadSnapshotList(input.list);
  const selected = input.period ? all.filter((s) => s.period === input.period) : all;
  return pageOf(selected, `snapshots:${input.list}`, input.query, input.limit);
}

export async function currentSnapshot(input: { list: RankingList }) {
  const board = await loadCurrentBoard(input.list);
  if (!board) {
    throw new SemanticError("no_current_snapshot", 404, `the ${input.list} list has no current snapshot`, { list: input.list });
  }
  return { snapshot: board.snapshot, links: { ...semanticLinks.list(input.list), ...semanticLinks.snapshot(board.snapshot.id) } };
}

/** Accepts a list id (`model`) or its slug (`models`). */
export const LIST_VALUES = [...RANKING_LISTS, "coding-harnesses", "models", "productivity-tools"] as const;
