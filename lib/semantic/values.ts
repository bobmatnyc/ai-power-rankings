/**
 * PURE readers of stored snapshot values for the semantic API (ai-T25).
 *
 * Why: the conventional readers coerce: `entryScore()` treats 0 as missing,
 *   `formatRanking()` turns a missing score into 0, and `deriveCompleteScores()` invents
 *   absent factors from the overall score. A caller asking "was this measured?" needs the
 *   stored value exactly, and needs to know the tie decision is not stored.
 * What: `exactScore()` and `publishedRank()` read a stored entry without coercion.
 *   `factorsOf()` reports each engine factor (`FACTOR_KEYS`) as stored (any finite number,
 *   0 included) or missing (key absent). `tieRuleFor()` names the publish-time tie rule
 *   inferred from `algorithm_version`; `tiesFor()` lists other entries with an identical
 *   stored score. No I/O.
 * Test: `tests/unit/semantic-core-t25.test.ts`.
 */
import { FACTOR_KEYS } from "@/lib/scoring-profiles";
import type { Entry, Factors, Tie, TieRule } from "@/lib/semantic/schemas";
import type { RawRankingEntry } from "@/lib/tools/ranking-entry";

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The stored overall score: `score`, else `total_score`; 0 is a value; null when neither is a finite number. */
export function exactScore(entry: RawRankingEntry): number | null {
  // ai-T25: no `||` coercion; a stored 0 stays 0 and an absent score stays null (missing vs zero).
  if (finite(entry["score"])) return entry["score"];
  if (finite(entry["total_score"])) return entry["total_score"];
  return null;
}

/** The stored rank (`rank`, else `position`) when it is a positive integer; else null. */
export function publishedRank(entry: RawRankingEntry): number | null {
  for (const key of ["rank", "position"]) {
    const value = entry[key];
    if (Number.isInteger(value) && (value as number) > 0) return value as number;
  }
  return null;
}

/** Each engine factor as stored, or missing. Never derived from the overall score. */
export function factorsOf(entry: RawRankingEntry): Factors {
  const stored = entry["factor_scores"];
  const scores = stored && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
  const values: Factors["values"] = {};
  for (const key of FACTOR_KEYS) {
    const value = scores[key];
    // ai-T25: a present finite number (0 included) is stored; an absent or non-numeric key is missing, with no value.
    values[key] = finite(value) ? { status: "stored", value } : { status: "missing", value: null, reason: "not_in_snapshot" };
  }
  return { basis: "factor_scores_only", observations: "unavailable", dataCompleteness: "unavailable", values };
}

/**
 * The tie rule a snapshot was most likely published with (R3).
 * ai-T25: the tie decision is not stored, so this is inferred from `algorithm_version`
 * (`lib/v8-tie-order.ts` for 8.x per-list boards; slug order before v8) and labelled so.
 */
export function tieRuleFor(algorithmVersion: string): TieRule {
  const version = algorithmVersion.trim().replace(/^v/i, "");
  if (/^8\./.test(version)) {
    return {
      name: "v7.10-position-then-tool-id",
      source: "inferred_from_algorithm_version",
      description:
        "Equal scores keep the publish input order: published v7.10 position first, tools without one after, then tool id. Inferred, not stored.",
    };
  }
  if (/^\d/.test(version)) {
    return {
      name: "slug-asc",
      source: "inferred_from_algorithm_version",
      description: "Equal scores keep the publish input order, slug ascending. Inferred, not stored.",
    };
  }
  return { name: "unknown", source: "inferred_from_algorithm_version", description: "No tie rule is known for this algorithm version." };
}

/** Other entries of the same board whose stored score equals this tool's exactly, in board order. */
export function tiesFor(entries: readonly Entry[], toolId: string): Tie[] {
  const self = entries.find((e) => e.toolId === toolId);
  if (!self || self.score === null) return [];
  return entries
    .filter((e) => e.toolId !== toolId && e.score === self.score)
    .map((e) => ({ toolId: e.toolId, slug: e.slug, name: e.name, rank: e.rank, score: e.score as number }));
}

/** What a caller may conclude from a non-empty tie list (no per-pair claim). */
export function tieNote(ties: readonly Tie[]): string | null {
  return ties.length === 0
    ? null
    : "Tied entries keep the published order. Which tie-breaker separated a given pair is not stored and is not claimed.";
}
