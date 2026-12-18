/**
 * PURE comparison of one tool across two snapshot boards (ai-T25).
 *
 * Why: "my score rose but my rank fell" is two observations: the score belongs to the
 *   tool, the rank also depends on every peer. A caller needs both deltas with fixed sign
 *   rules, and the peers that explain the rank change, checked before they are shown.
 * What: `compareBoards()` returns the status (`compared`, `new_entrant`, `dropped`,
 *   `list_changed`), both observations, `scoreDelta = to.score - from.score` (null when the
 *   method or list changed or a side is absent), `placesGained = from.rank - to.rank` (null
 *   unless compared) and `methodChanged`. `evidenceFor()` adds the ahead sets (peers ranked
 *   above the tool, over the whole board), the peers that joined or left the ahead set,
 *   crossings, ties and factor deltas, and runs the invariant checks: every rank is
 *   1 + the number of entries above it, tool ids are unique per board, and
 *   `placesGained == |leftAhead| - |joinedAhead|`. A failed check is returned, not hidden.
 * Test: `tests/unit/semantic-core-t25.test.ts`, `tests/unit/semantic-compare-t25.test.ts`.
 */
import type { Entry, Factors, Observation, Peer, Snapshot } from "@/lib/semantic/schemas";
import { tiesFor } from "@/lib/semantic/values";

export interface Board {
  snapshot: Snapshot;
  entries: Entry[];
  /** Stored factor scores per tool id, read from the same rows as `entries`. */
  factors: ReadonlyMap<string, Factors>;
}

export type ChangeStatus = "compared" | "new_entrant" | "dropped" | "list_changed";

export interface Comparison {
  status: ChangeStatus;
  from: Observation;
  to: Observation;
  scoreDelta: number | null;
  placesGained: number | null;
  methodChanged: boolean;
  methodNote: string | null;
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

function observe(board: Board, entry: Entry | undefined): Observation {
  const s = board.snapshot;
  return {
    id: s.id,
    list: s.list,
    period: s.period,
    publishedAt: s.publishedAt,
    profileSet: s.profileSet,
    present: entry !== undefined,
    score: entry?.score ?? null,
    rank: entry?.rank ?? null,
    publishedRank: entry?.publishedRank ?? null,
    tier: entry?.tier ?? null,
  };
}

/**
 * Precondition: `from.snapshot.id !== to.snapshot.id` and the tool is on at least one board.
 * Postcondition: `placesGained` is non-null only for `compared`; `scoreDelta` is non-null
 * only for `compared` with equal algorithm versions and both scores stored.
 */
export function compareBoards(from: Board, to: Board, toolId: string): Comparison {
  const before = from.entries.find((e) => e.toolId === toolId);
  const after = to.entries.find((e) => e.toolId === toolId);
  const methodChanged = from.snapshot.algorithmVersion !== to.snapshot.algorithmVersion;
  const methodNote = methodChanged
    ? `Scores come from different methods (${from.snapshot.profileSet} and ${to.snapshot.profileSet}); scoreDelta is not given. Rank movement is still a board fact.`
    : null;
  const status: ChangeStatus =
    from.snapshot.list !== to.snapshot.list ? "list_changed" : !before ? "new_entrant" : !after ? "dropped" : "compared";
  const compared = status === "compared" && before && after;
  return {
    status,
    from: observe(from, before),
    to: observe(to, after),
    scoreDelta:
      compared && !methodChanged && before.score !== null && after.score !== null ? round3(after.score - before.score) : null,
    // ai-T25: ranks are never compared across lists, and a side with no rank has no movement.
    placesGained: compared ? before.rank - after.rank : null,
    methodChanged,
    methodNote,
  };
}

export interface Evidence {
  aheadBefore: Peer[] | null;
  aheadAfter: Peer[] | null;
  crossings: Array<Peer & { direction: "passed_tool" | "passed_by_tool" }>;
  joinedAhead: Array<Peer & { reason: "passed_tool" | "new_on_board" }>;
  leftAhead: Array<Peer & { reason: "passed_by_tool" | "left_board" }>;
  reconciliation: { placesGained: number; leftAheadCount: number; joinedAheadCount: number; rule: string } | null;
  ties: { from: ReturnType<typeof tiesFor>; to: ReturnType<typeof tiesFor> };
  factorDeltas: Record<string, number | null>;
  checks: { passed: string[]; failed: string[] };
}

/**
 * PURE: true when every entry's rank is 1 + the number of entries above it in board order,
 * so ranks are exactly 1..n with no duplicate or gap.
 */
export function ranksMatchAhead(entries: readonly Entry[]): boolean {
  return entries.every((e, i) => e.rank === i + 1);
}

const uniqueIds = (entries: readonly Entry[]) => new Set(entries.map((e) => e.toolId)).size === entries.length;

export function evidenceFor(from: Board, to: Board, toolId: string, comparison: Comparison): Evidence {
  const fromById = new Map(from.entries.map((e) => [e.toolId, e]));
  const toById = new Map(to.entries.map((e) => [e.toolId, e]));
  const before = fromById.get(toolId);
  const after = toById.get(toolId);
  const peer = (id: string, name: string): Peer => {
    const b = fromById.get(id);
    const a = toById.get(id);
    return { toolId: id, name, before: b ? { rank: b.rank, score: b.score } : null, after: a ? { rank: a.rank, score: a.score } : null };
  };
  const aheadOf = (board: Board, self: Entry | undefined) =>
    self ? board.entries.filter((e) => e.toolId !== toolId && e.rank < self.rank).map((e) => peer(e.toolId, e.name)) : null;
  const aheadBefore = aheadOf(from, before);
  const aheadAfter = aheadOf(to, after);

  const checks = { passed: [] as string[], failed: [] as string[] };
  const check = (name: string, ok: boolean) => (ok ? checks.passed : checks.failed).push(name);
  check("uniqueToolIds", uniqueIds(from.entries) && uniqueIds(to.entries));
  check("rankMatchesAhead", ranksMatchAhead(from.entries) && ranksMatchAhead(to.entries));

  let joinedAhead: Evidence["joinedAhead"] = [];
  let leftAhead: Evidence["leftAhead"] = [];
  let reconciliation: Evidence["reconciliation"] = null;
  if (comparison.status === "compared" && aheadBefore && aheadAfter && before && after) {
    const beforeIds = new Set(aheadBefore.map((p) => p.toolId));
    const afterIds = new Set(aheadAfter.map((p) => p.toolId));
    joinedAhead = aheadAfter
      .filter((p) => !beforeIds.has(p.toolId))
      .map((p) => ({ ...p, reason: p.before ? ("passed_tool" as const) : ("new_on_board" as const) }));
    leftAhead = aheadBefore
      .filter((p) => !afterIds.has(p.toolId))
      .map((p) => ({ ...p, reason: p.after ? ("passed_by_tool" as const) : ("left_board" as const) }));
    const placesGained = before.rank - after.rank;
    check("deltaMatchesAhead", aheadAfter.length - aheadBefore.length === after.rank - before.rank);
    check("deltaMatchesCrossings", placesGained === leftAhead.length - joinedAhead.length);
    reconciliation = {
      placesGained,
      leftAheadCount: leftAhead.length,
      joinedAheadCount: joinedAhead.length,
      rule: "placesGained = leftAhead - joinedAhead (each peer that joins the ahead set costs one place; each that leaves gains one)",
    };
  }
  const asCrossing = (p: Peer, direction: "passed_tool" | "passed_by_tool") => ({
    toolId: p.toolId,
    name: p.name,
    before: p.before,
    after: p.after,
    direction,
  });
  const crossings: Evidence["crossings"] = [
    ...joinedAhead.filter((p) => p.reason === "passed_tool").map((p) => asCrossing(p, "passed_tool")),
    ...leftAhead.filter((p) => p.reason === "passed_by_tool").map((p) => asCrossing(p, "passed_by_tool")),
  ];

  const factorDeltas: Record<string, number | null> = {};
  const fromFactors = from.factors.get(toolId);
  const toFactors = to.factors.get(toolId);
  for (const key of Object.keys(toFactors?.values ?? fromFactors?.values ?? {})) {
    const a = fromFactors?.values[key];
    const b = toFactors?.values[key];
    factorDeltas[key] =
      comparison.status === "compared" && !comparison.methodChanged && a?.status === "stored" && b?.status === "stored"
        ? round3(b.value - a.value)
        : null;
  }

  return {
    aheadBefore,
    aheadAfter,
    crossings,
    joinedAhead,
    leftAhead,
    reconciliation,
    ties: { from: tiesFor(from.entries, toolId), to: tiesFor(to.entries, toolId) },
    factorDeltas,
    checks,
  };
}
