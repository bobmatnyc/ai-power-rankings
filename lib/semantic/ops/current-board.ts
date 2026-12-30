import { loadCurrentRankingsCached } from "@/lib/rankings/cached-current-rankings";
import type { CurrentRankingRow } from "@/lib/rankings/current-rankings";
import { rankingListMeta, type RankingList } from "@/lib/rankings/lists";
import { semanticLinks } from "../links";

/** A single read pins the display rows, evidence and header to the same snapshot. */
export async function getCurrentBoard(list: RankingList, openWeightOnly = false) {
  const current = openWeightOnly
    ? await loadCurrentRankingsCached(list, { openWeightOnly })
    : await loadCurrentRankingsCached(list);
  const snapshot = current?.snapshot;
  const rows = current?.rankings ?? [];
  const rankings: CurrentRankingRow[] = JSON.parse(JSON.stringify(rows));
  return {
    list,
    openWeightOnly,
    snapshotId: snapshot?.id ?? null,
    period: snapshot?.period ?? null,
    header: {
      version: snapshot?.algorithm_version || "v1.0",
      publishedAt: snapshot ? (snapshot.published_at ?? snapshot.created_at).toISOString() : null,
    },
    meta: rankingListMeta(list, rows.length, current?.metricRowCount ?? 0),
    rankings,
    entries: current?.entries ?? [],
    links: { ...semanticLinks.list(list), ...(snapshot ? semanticLinks.snapshot(snapshot.id) : {}) },
  };
}
