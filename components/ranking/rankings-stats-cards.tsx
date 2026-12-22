"use client";

import type { Dictionary } from "@/i18n/get-dictionary";

/**
 * The four stat cards above the rankings grid (moved out of `rankings-grid.tsx`, #186).
 *
 * #305: the counts are the list's own rows (an empty list shows 0), never a placeholder.
 */
export function RankingsStatsCards({
  dict,
  loading,
  totalTools,
  categoriesCount,
  avgScore,
  lastUpdateDate,
}: {
  dict: Dictionary;
  loading: boolean;
  totalTools: number;
  categoriesCount: number;
  avgScore: number;
  lastUpdateDate: string;
}): React.JSX.Element {
  const labels = dict.rankings.stats;
  return (
    <div className="aipr-stats">
      {[
        [labels.totalTools, totalTools],
        [labels.categories, categoriesCount],
        [labels.avgScore, totalTools ? avgScore.toFixed(1) : "—"],
        [labels.lastUpdate, lastUpdateDate || "—"],
      ].map(([label, value]) => (
        <div key={label}>
          <div>{label}</div>
          <div className="text-2xl font-bold">{loading ? "…" : value}</div>
        </div>
      ))}
      <a href="#ranking-tiers">{dict.rankings.tierLegend.title}</a>
    </div>
  );
}
