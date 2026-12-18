/**
 * Semantic API v1 board operations: `list_entries`, `get_entry`, `get_method` (ai-T25).
 *
 * Why: a caller reading a board needs the rows the site shows, each tool's own stored
 *   values (exact score, published rank, factor scores, ties) and the method that produced
 *   them, without coercion and without invented factors.
 * What: `listEntries()` pages one snapshot's board in board order (`rank` 1..n, same rows as
 *   `/api/rankings` for that snapshot). `getEntry()` is one tool's entry with its peers
 *   (counted over the whole board), ties and stored factors; an entry the board does not
 *   show is 404 `entry_not_found` with the reason. `getMethod()` is the snapshot's own
 *   profile weights from `config/scoring-profiles.json`, the inferred tie rule, and the
 *   statement that the engine version is not recorded (R2).
 * Test: `tests/unit/semantic-api-t25.test.ts`.
 */
import { rankingsRepository } from "@/lib/db/repositories/rankings.repository";
import { ToolsRepository } from "@/lib/db/repositories/tools.repository";
import { hasCodingMetric, isMetricGatedList, listOfTool, listTierScheme } from "@/lib/rankings/lists";
import { FACTOR_KEYS, loadCheckedInScoringProfiles } from "@/lib/scoring-profiles";
import { loadSnapshotBoard } from "@/lib/semantic/board";
import { SemanticError } from "@/lib/semantic/errors";
import { semanticLinks } from "@/lib/semantic/links";
import { pageOf } from "@/lib/semantic/tokens";
import { tieNote, tiesFor } from "@/lib/semantic/values";
import { isNoindexToolSlug } from "@/lib/seo/url-table";
import { rankingEntries } from "@/lib/tools/ranking-entry";

const BASIS = "board_view_current_rules" as const;

export async function listEntries(input: { id: string; limit: number; query: Record<string, string> }) {
  const board = await loadSnapshotBoard(input.id);
  const page = pageOf(board.entries, `entries:${board.snapshot.id}`, input.query, input.limit);
  return {
    snapshot: board.snapshot,
    entryCount: board.entries.length,
    basis: BASIS,
    ...page,
    links: semanticLinks.snapshot(board.snapshot.id),
  };
}

type AbsenceReason = "not_in_snapshot" | "tool_missing" | "tool_not_in_list" | "noindex" | "gated_unmeasured" | "not_on_board";

/** Why a stored snapshot's board does not show `toolId` (only read on the 404 path). */
async function absenceReason(snapshotId: string, list: string, toolId: string): Promise<AbsenceReason> {
  const row = await rankingsRepository.findById(snapshotId);
  const stored = rankingEntries(row?.data).some((e) => typeof e["tool_id"] === "string" && e["tool_id"].toLowerCase() === toolId.toLowerCase());
  if (!stored) return "not_in_snapshot";
  const [tool] = await new ToolsRepository().findByIds([toolId]);
  if (!tool) return "tool_missing";
  if (listOfTool(tool["kind"], tool["modality"]) !== list) return "tool_not_in_list";
  if (isNoindexToolSlug(tool.slug)) return "noindex";
  if (isMetricGatedList(list as never) && !hasCodingMetric(tool)) return "gated_unmeasured";
  return "not_on_board";
}

export async function getEntry(input: { id: string; toolId: string }) {
  const board = await loadSnapshotBoard(input.id);
  const toolId = input.toolId.toLowerCase();
  const entry = board.entries.find((e) => e.toolId.toLowerCase() === toolId);
  if (!entry) {
    const reason = await absenceReason(board.snapshot.id, board.snapshot.list, toolId);
    throw new SemanticError("entry_not_found", 404, `tool ${input.toolId} is not on this snapshot's board`, {
      reason,
      snapshotId: board.snapshot.id,
      toolId: input.toolId,
    });
  }
  const aheadCount = board.entries.filter((e) => e.rank < entry.rank).length;
  const ties = tiesFor(board.entries, entry.toolId);
  return {
    snapshot: board.snapshot,
    entry,
    peers: { aheadCount, behindCount: board.entries.length - aheadCount - 1, entryCount: board.entries.length },
    ties,
    tieNote: tieNote(ties),
    factors: board.factors.get(entry.toolId)!,
    basis: BASIS,
    links: { ...semanticLinks.snapshot(board.snapshot.id), ...semanticLinks.entry(board.snapshot.id, entry.toolId) },
  };
}

export async function getMethod(input: { id: string }) {
  const board = await loadSnapshotBoard(input.id);
  const { snapshot } = board;
  const set = loadCheckedInScoringProfiles().profileSets[snapshot.profileSet];
  // v7.10 is one legacy table (`all`); v8.x has one profile per list.
  const profileName = set ? (set.profiles[snapshot.list] ? snapshot.list : set.profiles["all"] ? "all" : null) : null;
  const profile = profileName && set ? set.profiles[profileName]! : null;
  return {
    snapshot,
    profileSet: snapshot.profileSet,
    profile: profileName,
    status: set ? set.status : ("unknown_profile_set" as const),
    frozen: set ? set.frozen : null,
    weights: profile ? { ...profile.weights } : null,
    declaredTotal: profile ? profile.declaredTotal : null,
    provisional: {
      value: profile?.provisional !== undefined,
      note: profile?.provisional ?? null,
      publicNote: profile?.publicNote === true,
    },
    scale: "0-100" as const,
    rankOrder: "1 = best" as const,
    tierScheme: listTierScheme(board.entries.length),
    tieRule: snapshot.tieRule,
    engine: snapshot.engine,
    factorKeys: [...FACTOR_KEYS],
    links: semanticLinks.snapshot(snapshot.id),
  };
}
