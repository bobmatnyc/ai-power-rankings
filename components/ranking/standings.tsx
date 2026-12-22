import Link from "next/link";
import { RankingChange } from "@/components/ui/ranking-change";
import { ToolIcon } from "@/components/ui/tool-icon";
import type { Dictionary } from "@/i18n/get-dictionary";
import { trackEvent } from "@/lib/analytics/track";
import { calculateTier } from "@/lib/ranking-utils";
import type { RankingData } from "./ranking-card";

export function Standings({ rows, lang, dict }: { rows: RankingData[]; lang: string; dict: Dictionary }) {
  const { columns, sort } = dict.rankings;
  return (
    <table className="aipr-standings">
      <thead>
        <tr>
          {[sort.rank, columns.tool, columns.category, columns.tier, columns.change, sort.score].map(label =>
            <th key={label} scope="col">{label}</th>
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map(({ rank, tier, tool, previousRank, changeReason, scores }) => {
          const slug = tool.slug || tool.id;
          const score = scores?.overall;
          const band = tier || calculateTier(rank);
          const category = (
            <Link
              href={`/${lang}/tools?category=${tool.category}`}
              onClick={() => trackEvent("filter_use", {
                filter_name: "category", filter_value: tool.category, page_type: "rankings",
              })}
              className="capitalize text-muted-foreground hover:text-primary"
            >
              {tool.category.replace(/[-_]/g, " ")}
            </Link>
          );
          return (
            <tr key={tool.id}>
              <td>{rank}</td>
              <td>
                <Link
                  className="aipr-tool"
                  href={`/${lang}/tools/${slug}`}
                  onClick={() => trackEvent("ranking_row_click", {
                    tool_slug: slug, rank, list_name: "rankings", tool_category: tool.category,
                  })}
                >
                  <ToolIcon name={tool.name} slug={slug} logo={tool.logo} size={32} />
                  <span>{tool.name}{tool.version && <small data-testid="model-version">Version {tool.version}</small>}</span>
                </Link>
                <div className="aipr-mobile-category">{category}</div>
              </td>
              <td>{category}</td>
              <td><span className="aipr-tier" data-tier={band}>{band}</span></td>
              <td><RankingChange previousRank={previousRank} currentRank={rank} changeReason={changeReason} size="sm" showIcon={false} /></td>
              <td>
                <div className="aipr-score">
                  {Number.isFinite(score) && <span aria-hidden="true"><i style={{ width: `${Math.max(0, Math.min(score, 100))}%` }} /></span>}
                  {Number.isFinite(score) ? score.toFixed(1) : "—"}
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
