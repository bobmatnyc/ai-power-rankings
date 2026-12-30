import { describe, expect, it } from "vitest";

/**
 * ai-T25: the pure core of the semantic API — value readers, tie rule, comparison, tokens.
 *
 * Why: the sign rules, the missing-vs-zero rule, the tie labelling and the evidence checks
 *   decide what a caller may conclude; each is tested without I/O.
 * What: builds small boards in memory and checks `exactScore`, `factorsOf`, `tieRuleFor`,
 *   `tiesFor`, `compareBoards`, `evidenceFor`, cursors and change ids.
 * Test: `npx vitest run tests/unit/semantic-core-t25.test.ts`. No network, no database.
 */
import { type Board, compareBoards, evidenceFor, ranksMatchAhead } from "../../lib/semantic/compare-core";
import { SemanticError } from "../../lib/semantic/errors";
import type { Entry, Snapshot } from "../../lib/semantic/schemas";
import { decodeChangeId, decodeCursor, encodeChangeId, encodeCursor, pageOf } from "../../lib/semantic/tokens";
import { exactScore, factorsOf, publishedRank, tieRuleFor, tiesFor } from "../../lib/semantic/values";

const snap = (id: string, over: Partial<Snapshot> = {}): Snapshot => ({
  id, list: "harness", period: "2026-11", publishedAt: null, isCurrent: false, profileSet: "v8.1", algorithmVersion: "8.1",
  tieRule: tieRuleFor("8.1"), supersedes: null, engine: { recorded: false, note: "" }, storedEntryCount: 0, ...over,
});
const entry = (toolId: string, rank: number, score: number | null): Entry => ({
  toolId, slug: toolId, name: toolId.toUpperCase(), rank, publishedRank: rank, score, scoreStatus: score === null ? "missing" : "stored",
  tier: "S", movement: { previousRank: null, rankChange: 0, direction: "new" }, reconstructed: false,
});
const board = (s: Snapshot, entries: Entry[]): Board => ({ snapshot: s, entries, factors: new Map() });

describe("stored value readers (missing vs zero)", () => {
  it("exactScore keeps 0, reads total_score as a fallback, and is null when absent", () => {
    expect(exactScore({ score: 0 })).toBe(0);
    expect(exactScore({ total_score: 41.5 })).toBe(41.5);
    expect(exactScore({})).toBeNull();
    expect(exactScore({ score: "80" })).toBeNull();
  });

  it("factorsOf: a stored 0 is stored with value 0; an absent key is missing with no value; nothing is derived", () => {
    const f = factorsOf({ score: 90, factor_scores: { agenticCapability: 0, innovation: 55 } });
    expect(f.values["agenticCapability"]).toEqual({ status: "stored", value: 0 });
    expect(f.values["innovation"]).toEqual({ status: "stored", value: 55 });
    expect(f.values["marketTraction"]).toEqual({ status: "missing", value: null, reason: "not_in_snapshot" });
    expect(Object.keys(f.values)).toHaveLength(8);
  });

  it("publishedRank reads a positive integer rank or position, else null", () => {
    expect(publishedRank({ rank: 3 })).toBe(3);
    expect(publishedRank({ position: 2 })).toBe(2);
    expect(publishedRank({ rank: 0 })).toBeNull();
  });
});

describe("tie rule and ties", () => {
  it.each([
    ["8.1", "v7.10-position-then-tool-id"],
    ["v8.0", "v7.10-position-then-tool-id"],
    ["7.10", "slug-asc"],
    ["", "unknown"],
  ])("algorithm %s infers %s, labelled as inferred", (version, name) => {
    expect(tieRuleFor(version)).toMatchObject({ name, source: "inferred_from_algorithm_version" });
  });

  it("tiesFor lists only other entries with an identical stored score, in board order", () => {
    const entries = [entry("a", 1, 90), entry("b", 2, 85), entry("c", 3, 85), entry("d", 4, 85.001)];
    expect(tiesFor(entries, "b").map((t) => t.toolId)).toEqual(["c"]);
    expect(tiesFor(entries, "a")).toEqual([]);
  });
});

describe("compareBoards and evidenceFor", () => {
  const from = board(snap("f"), [entry("x", 1, 80), entry("t", 2, 70), entry("y", 3, 60)]);
  const to = board(snap("t2"), [entry("y", 1, 90), entry("n", 2, 85), entry("t", 3, 75), entry("x", 4, 50)]);

  it("score up, rank down: scoreDelta > 0 and placesGained < 0 together", () => {
    const c = compareBoards(from, to, "t");
    expect(c).toMatchObject({ status: "compared", scoreDelta: 5, placesGained: -1, methodChanged: false });
  });

  it("the ahead sets reconcile: placesGained = |leftAhead| - |joinedAhead|", () => {
    const c = compareBoards(from, to, "t");
    const e = evidenceFor(from, to, "t", c);
    expect(e.joinedAhead.map((p) => [p.toolId, p.reason])).toEqual([["y", "passed_tool"], ["n", "new_on_board"]]);
    expect(e.leftAhead.map((p) => [p.toolId, p.reason])).toEqual([["x", "passed_by_tool"]]);
    expect(e.crossings.map((p) => [p.toolId, p.direction])).toEqual([["y", "passed_tool"], ["x", "passed_by_tool"]]);
    expect(e.reconciliation).toMatchObject({ placesGained: -1, leftAheadCount: 1, joinedAheadCount: 2 });
    expect(e.checks.failed).toEqual([]);
  });

  it("a different algorithm version: methodChanged, scoreDelta null, rank movement kept", () => {
    const c = compareBoards(board(snap("f", { algorithmVersion: "8.0", profileSet: "v8.0" }), from.entries), to, "t");
    expect(c).toMatchObject({ methodChanged: true, scoreDelta: null, placesGained: -1 });
    expect(c.methodNote).toContain("v8.0");
  });

  it("another list is list_changed with no deltas; an absent side is new_entrant / dropped with null movement", () => {
    expect(compareBoards(board(snap("f", { list: "model" }), from.entries), to, "t")).toMatchObject({ status: "list_changed", placesGained: null, scoreDelta: null });
    expect(compareBoards(from, to, "n")).toMatchObject({ status: "new_entrant", placesGained: null, scoreDelta: null, from: { present: false, rank: null } });
    expect(compareBoards(to, from, "n")).toMatchObject({ status: "dropped", placesGained: null, scoreDelta: null, to: { present: false } });
  });

  it("duplicate ranks or tool ids fail the checks", () => {
    expect(ranksMatchAhead([entry("a", 1, 1), entry("b", 1, 1)])).toBe(false);
    const dup = board(snap("t3"), [entry("y", 1, 90), entry("t", 2, 75), entry("t", 3, 70)]);
    const e = evidenceFor(from, dup, "t", compareBoards(from, dup, "t"));
    expect(e.checks.failed).toContain("uniqueToolIds");
  });
});

describe("cursors and change ids", () => {
  const q = { limit: "2" };
  it("a cursor round-trips for its scope and query, and is refused for another", () => {
    const c = encodeCursor("entries:s1", q, 2);
    expect(decodeCursor(c, "entries:s1", { ...q, cursor: c })).toBe(2);
    expect(() => decodeCursor(c, "entries:s2", q)).toThrow(SemanticError);
    expect(() => decodeCursor(c, "entries:s1", { limit: "3" })).toThrow(/another query/);
    expect(() => decodeCursor("not-a-cursor", "entries:s1", q)).toThrow(/not a token/);
  });

  it("pageOf pages and stops with nextCursor null", () => {
    const first = pageOf([1, 2, 3], "s", q, 2);
    expect(first.items).toEqual([1, 2]);
    expect(pageOf([1, 2, 3], "s", { ...q, cursor: first.nextCursor! }, 2)).toEqual({ items: [3], nextCursor: null });
  });

  it("a change id round-trips; anything else is bad_change_id", () => {
    const key = { list: "harness", toolId: "t", from: "a", to: "b" };
    expect(decodeChangeId(encodeChangeId(key))).toEqual(key);
    expect(() => decodeChangeId("c2.xyz")).toThrow(SemanticError);
  });
});
