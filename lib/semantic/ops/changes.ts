/**
 * Semantic API v1 `compare_rank` and `get_evidence` (ai-T25).
 *
 * Why: the question "why did my score rise while my rank fell?" needs both observations
 *   with fixed sign rules, and the peers that explain the rank change, checked before they
 *   are shown. A comparison the data cannot support (another list, another method, a side
 *   with no entry) must say so instead of returning a number.
 * What: `compareRank()` needs all four of `list`, `toolId`, `from`, `to`. The same snapshot
 *   twice is 400 `same_snapshot`; `list` other than the `to` snapshot's list is 400
 *   `list_mismatch`; a tool on neither board is 404 `tool_not_found` (no such tool) or 409
 *   `tool_absent_both`. Otherwise it returns `compareBoards()` and a `changeId`.
 *   `getEvidence()` recomputes the same comparison from the `changeId` (stateless: it
 *   resolves while both snapshots exist) and adds the peer evidence; any failed invariant
 *   is 500 `evidence_inconsistent` with the failed check names and no explanation.
 *   R11: factor history is private (D20), so `factorHistory` is "unavailable" and the
 *   explanation stops at the ranking.
 * Test: `tests/unit/semantic-compare-t25.test.ts`.
 */
import { ToolsRepository } from "@/lib/db/repositories/tools.repository";
import type { RankingList } from "@/lib/rankings/lists";
import { loadSnapshotBoard, UUID_RE } from "@/lib/semantic/board";
import { type Board, type Comparison, compareBoards, evidenceFor } from "@/lib/semantic/compare-core";
import { SemanticError } from "@/lib/semantic/errors";
import { semanticLinks } from "@/lib/semantic/links";
import { type ChangeKey, decodeChangeId, encodeChangeId } from "@/lib/semantic/tokens";
import { tiesFor } from "@/lib/semantic/values";

const BASIS = "board_view_current_rules" as const;

async function resolveComparison(key: ChangeKey): Promise<{ from: Board; to: Board; comparison: Comparison; changeId: string }> {
  if (key.from.toLowerCase() === key.to.toLowerCase()) {
    throw new SemanticError("same_snapshot", 400, "from and to name the same snapshot; nothing to compare", { id: key.from });
  }
  const [from, to] = await Promise.all([loadSnapshotBoard(key.from), loadSnapshotBoard(key.to)]);
  if (key.list !== to.snapshot.list) {
    throw new SemanticError("list_mismatch", 400, `list ${key.list} is not the list of the to snapshot (${to.snapshot.list})`, {
      list: key.list,
      toList: to.snapshot.list,
    });
  }
  const toolId = key.toolId.toLowerCase();
  const comparison = compareBoards(from, to, toolId);
  if (!comparison.from.present && !comparison.to.present) {
    const [tool] = await new ToolsRepository().findByIds([toolId]);
    if (!tool) throw new SemanticError("tool_not_found", 404, `no tool has id ${key.toolId}`, { toolId: key.toolId });
    throw new SemanticError("tool_absent_both", 409, "the tool is on neither snapshot's board", {
      toolId: key.toolId,
      from: from.snapshot.id,
      to: to.snapshot.id,
    });
  }
  return { from, to, comparison, changeId: encodeChangeId({ list: key.list, toolId, from: from.snapshot.id, to: to.snapshot.id }) };
}

export async function compareRank(input: { list: RankingList; toolId: string; from: string; to: string }) {
  const { from, to, comparison, changeId } = await resolveComparison(input);
  const toolId = input.toolId.toLowerCase();
  return {
    changeId,
    toolId,
    list: input.list,
    ...comparison,
    ties: { from: tiesFor(from.entries, toolId), to: tiesFor(to.entries, toolId) },
    basis: BASIS,
    links: {
      ...semanticLinks.evidence(changeId),
      ...semanticLinks.compare(input.list, toolId, from.snapshot.id, to.snapshot.id),
      fromBoard: semanticLinks.snapshot(from.snapshot.id).board,
      toBoard: semanticLinks.snapshot(to.snapshot.id).board,
    },
  };
}

export async function getEvidence(input: { changeId: string }) {
  const key = decodeChangeId(input.changeId);
  if (![key.toolId, key.from, key.to].every((id) => UUID_RE.test(id))) {
    throw new SemanticError("bad_change_id", 400, "changeId is not an id compare_rank issued");
  }
  const { from, to, comparison, changeId } = await resolveComparison(key);
  const evidence = evidenceFor(from, to, key.toolId.toLowerCase(), comparison);
  if (evidence.checks.failed.length > 0) {
    // ai-T25: a failed invariant blocks the explanation; only the failed check names are returned.
    throw new SemanticError("evidence_inconsistent", 500, "the stored boards do not reconcile; no explanation is returned", {
      failed: evidence.checks.failed,
      from: from.snapshot.id,
      to: to.snapshot.id,
    });
  }
  const toolId = key.toolId.toLowerCase();
  return {
    changeId,
    status: comparison.status,
    from: comparison.from,
    to: comparison.to,
    placesGained: comparison.placesGained,
    scoreDelta: comparison.scoreDelta,
    methodChanged: comparison.methodChanged,
    aheadBefore: evidence.aheadBefore,
    aheadAfter: evidence.aheadAfter,
    crossings: evidence.crossings,
    joinedAhead: evidence.joinedAhead,
    leftAhead: evidence.leftAhead,
    reconciliation: evidence.reconciliation,
    ties: {
      ...evidence.ties,
      note: "Ties are entries with an identical stored score. They keep the published order; the tie decision is not stored, so no tie-breaker is claimed for a pair.",
    },
    peerCoverage: "complete" as const,
    factors: { from: from.factors.get(toolId) ?? null, to: to.factors.get(toolId) ?? null, deltas: evidence.factorDeltas },
    factorHistory: "unavailable" as const,
    checks: { ok: true as const, passed: evidence.checks.passed },
    basis: BASIS,
    links: { ...semanticLinks.evidence(changeId), fromBoard: semanticLinks.snapshot(from.snapshot.id).board, toBoard: semanticLinks.snapshot(to.snapshot.id).board },
  };
}
