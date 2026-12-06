/**
 * The current board read behind the home and ranking pages, cached across requests (#524).
 *
 * Why: a cache-MISS render of `/en` (about 2.5 s TTFB) or `/en/rankings` re-read every
 *   board from Neon. The pages are ISR per locale, so each locale's regeneration in each
 *   region paid the same reads. One shared data-cache entry per board costs one read per
 *   refresh. #198: a failed or empty read must never be stored and then served as an
 *   empty top list.
 * What: `loadCurrentRankingsCached()` is `loadCurrentRankings()` through `unstable_cache`,
 *   keyed by list and options, tagged `rankings` (`CACHE_TAGS.RANKINGS`, which every purge
 *   of the ranking pages revalidates), and kept for the pages' 300 s ISR window. A read
 *   that throws is rethrown and not stored. A read with no snapshot or no rows is returned
 *   to the caller as before and not stored. Each such read logs one warning naming the
 *   list and the cause (`error` or `empty`), since with a stale entry Next serves the old
 *   board in its place. The snapshot dates come back as `Date`s.
 * Test: `tests/unit/rankings-cache-524.test.ts`, `tests/unit/rankings-cache-tag-purge-524.test.ts`.
 */
import { unstable_cache } from "next/cache";
import { loggers } from "@/lib/logger";
import { type BoardOptions, type CurrentListBoard, loadCurrentRankings } from "@/lib/rankings/current-rankings";
import { DEFAULT_RANKING_LIST, type RankingList } from "@/lib/rankings/lists";

/**
 * `CACHE_TAGS.RANKINGS` in lib/cache/invalidation.service.ts. Spelled out because importing
 * that module starts the memory cache's cleanup timer; a test pins it to that constant.
 */
export const RANKINGS_CACHE_TAG = "rankings";

/** #524: the ranking pages' `revalidate`; a shorter value would shorten the pages' ISR window. */
const RANKINGS_CACHE_SECONDS = 300;

/** #524: carries a board that must not be stored; `unstable_cache` stores only a resolved value. */
class UncachedBoard extends Error {
  constructor(readonly board: CurrentListBoard | null) {
    super("#524: an empty board read is not cached");
  }
}

// #524: throw on an empty read so `unstable_cache` stores nothing (#198); the wrapper returns it.
async function readStorableBoard(list: RankingList, options: BoardOptions): Promise<CurrentListBoard> {
  let board: CurrentListBoard | null;
  try {
    // #195: the unfiltered read keeps its one-argument call.
    board = options.openWeightOnly ? await loadCurrentRankings(list, options) : await loadCurrentRankings(list);
  } catch (error) {
    warnUncached(list, options, "error", error);
    throw error;
  }
  if (!board || board.rankings.length === 0) {
    warnUncached(list, options, "empty");
    throw new UncachedBoard(board);
  }
  return board;
}

// #524: logged here, not in the page: with a stale entry Next swallows this read's rejection
// during background revalidation and serves the last good board for another 300 s.
function warnUncached(list: RankingList, options: BoardOptions, cause: "error" | "empty", error?: unknown) {
  loggers.ranking.warn("#524: board read failed or empty; not cached", {
    list,
    openWeightOnly: options.openWeightOnly === true,
    cause,
    ...(cause === "error" ? { error: error instanceof Error ? error.message : String(error) } : {}),
    cached: false,
  });
}

const readBoardCached = unstable_cache(readStorableBoard, ["current-rankings", "v1"], {
  revalidate: RANKINGS_CACHE_SECONDS,
  tags: [RANKINGS_CACHE_TAG],
});

/** #524: a cached entry is JSON; the snapshot's dates are revived so callers keep `toISOString()`. */
function withSnapshotDates(board: CurrentListBoard): CurrentListBoard {
  const { snapshot } = board;
  return {
    ...board,
    snapshot: {
      ...snapshot,
      published_at: snapshot.published_at ? new Date(snapshot.published_at) : null,
      created_at: new Date(snapshot.created_at),
      updated_at: new Date(snapshot.updated_at),
    },
  };
}

/** `loadCurrentRankings()` through the shared `rankings`-tagged cache; same results and errors. */
export async function loadCurrentRankingsCached(
  list: RankingList = DEFAULT_RANKING_LIST,
  options: BoardOptions = {}
): Promise<CurrentListBoard | null> {
  try {
    return withSnapshotDates(await readBoardCached(list, options));
  } catch (error) {
    if (error instanceof UncachedBoard) return error.board;
    throw error;
  }
}
