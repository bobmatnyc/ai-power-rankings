import { cache } from "react";
import { loggers } from "@/lib/logger";
import { getCurrentBoard } from "@/lib/semantic/ops/current-board";
import { type RankingList, type RankingListMeta } from "@/lib/rankings/lists";

/** One list's board as the ranking page renders it (#186, #305). */
export interface ListBoard {
  /** Display rows in the `/api/rankings` JSON form (dates as ISO strings). #196: `?category=` reads `tool.subcategory`. */
  rankings: Array<{ tool?: { name?: string; subcategory?: string | null }; name?: string; updated_at?: string }>;
  /** The list's `list_meta` (D53/D63 index rules). */
  meta: RankingListMeta;
  /** #305: the published ranking's `algorithm.version` and `published_at`. */
  header: { version: string | null; publishedAt: string | null };
}

/** Share the same semantic operation across metadata and page rendering. */
export const loadListBoard = cache(async (list: RankingList, openWeightOnly = false): Promise<ListBoard> => {
  try {
    const { rankings, meta, header } = await getCurrentBoard(list, openWeightOnly);
    return { rankings, meta, header };
  } catch (error) {
    loggers.ranking.error("Failed to read rankings on server", { error, list });
    throw error; // ISR retains the last successful page.
  }
});
