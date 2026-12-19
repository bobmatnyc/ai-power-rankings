import type { BoardSource, CurrentRankingRow } from "@/lib/rankings/current-rankings";
import type { Entry } from "./schemas";
import { exactScore, publishedRank } from "./values";

/** Keep stored values separate from the site's display defaults, including on filtered boards. */
export function semanticEntry(r: CurrentRankingRow, source: BoardSource): Entry {
  // The stable id is the tools row UUID; the joined `tool.id` can be a JSONB id.
  const toolId = source.dbId ?? String(r.tool.id);
  const previousRank = typeof r.previousRank === "number" && r.previousRank > 0 ? r.previousRank : null;
  const rankChange = typeof r.rankChange === "number" ? r.rankChange : 0;
  const score = exactScore(source.entry);
  return {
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
  };
}
