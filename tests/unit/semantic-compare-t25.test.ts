import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ai-T25: `compare_rank` and `get_evidence` edge cases, through the real route handlers.
 *
 * Why: these are the cases where a careless answer misleads: a score that rose while the
 *   rank fell, tied scores, a measured zero vs a missing factor, comparisons the data
 *   cannot support, and stored boards that do not reconcile.
 * What: synthetic harness boards built for each case (labelled below), read through
 *   `semanticGet()`. Every 200 body is parsed with its output schema.
 *   - Nov 2026 (v8.1): A 1 (80), T 2 (70), B 3 (60), C 4 (50), E 5 (45).
 *   - Dec 2026 (v8.1): B 1 (90), N 2 (85, new), T 3 (75), D 4 (75, tie with T; D's tool id
 *     sorts before T's, so a re-sort by id would flip them), A 5 (74), C 6 (40). E dropped.
 *   - Oct 2026 (v8.0, another method): T 1 (65), A 2 (60).
 *   - Model Dec 2026: M 1 (88). Broken Dec 2026 harness copy: T listed twice.
 * Test: `npx vitest run tests/unit/semantic-compare-t25.test.ts`. No database, no network.
 */

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn, revalidateTag: () => {}, revalidatePath: () => {} }));
vi.mock("../../lib/db/connection", () => ({ getDb: () => ({}) }));
vi.mock("../../lib/db/repositories/rankings.repository", async () => (await import("./fixtures/semantic-store-t25")).rankingsModule());
vi.mock("../../lib/db/repositories/tools.repository", async () => (await import("./fixtures/semantic-store-t25")).toolsModule());

import { ResponseSchemas } from "../../lib/semantic/schemas";
import { addSnapshot, addTool, CODING_METRIC, resetStore, store, uuid } from "./fixtures/semantic-store-t25";
import { semanticGet } from "./helpers/semantic-client-t25";

const V1 = "/api/semantic/v1";
const OCT = uuid(100);
const NOV = uuid(101);
const DEC = uuid(102);
const MODEL = uuid(201);
const BROKEN = uuid(103);
const ID = { A: uuid(51), B: uuid(52), C: uuid(53), D: uuid(55), E: uuid(57), N: uuid(58), T: uuid(60), M: uuid(70), LONE: uuid(80) };

function seed() {
  resetStore();
  const t = Object.fromEntries(
    (["A", "B", "C", "D", "E", "N", "T"] as const).map((k) => [k, addTool({ id: ID[k], slug: `${k.toLowerCase()}-tool`, name: `Tool ${k}`, kind: "harness" })])
  );
  const m = addTool({ id: ID.M, slug: "m-model", name: "Model M", kind: "model", data: { ...CODING_METRIC } });
  addTool({ id: ID.LONE, slug: "lone", name: "Lone", kind: "harness" });
  addSnapshot({ id: OCT, list: "harness", period: "2026-10", version: "8.0", entries: [{ tool: t.T!, rank: 1, score: 65 }, { tool: t.A!, rank: 2, score: 60 }] });
  addSnapshot({
    id: NOV, list: "harness", period: "2026-11", version: "8.1",
    entries: [
      { tool: t.A!, rank: 1, score: 80 },
      { tool: t.T!, rank: 2, score: 70, factors: { agenticCapability: 0, technicalPerformance: 40 } },
      { tool: t.B!, rank: 3, score: 60 },
      { tool: t.C!, rank: 4, score: 50 },
      { tool: t.E!, rank: 5, score: 45 },
    ],
  });
  addSnapshot({
    id: DEC, list: "harness", period: "2026-12", version: "8.1", current: true,
    entries: [
      { tool: t.B!, rank: 1, score: 90 },
      { tool: t.N!, rank: 2, score: 85 },
      { tool: t.T!, rank: 3, score: 75, factors: { agenticCapability: 10, innovation: 50, technicalPerformance: 40 } },
      { tool: t.D!, rank: 4, score: 75 },
      { tool: t.A!, rank: 5, score: 74 },
      { tool: t.C!, rank: 6, score: 40 },
    ],
  });
  addSnapshot({ id: MODEL, list: "model", period: "2026-12", current: true, entries: [{ tool: m, rank: 1, score: 88 }] });
  addSnapshot({ id: BROKEN, list: "harness", period: "2026-09", entries: [{ tool: t.B!, rank: 1, score: 90 }, { tool: t.T!, rank: 2, score: 75 }, { tool: t.T!, rank: 3, score: 70 }] });
}

beforeEach(() => {
  seed();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const compareUrl = (toolId: string, from: string, to: string, list = "harness") => `${V1}/changes?list=${list}&toolId=${toolId}&from=${from}&to=${to}`;
async function ok(op: keyof typeof ResponseSchemas, url: string) {
  const res = await semanticGet(url);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ResponseSchemas[op].parse(res.body) as any;
}
async function fails(url: string, status: number, code: string) {
  const res = await semanticGet(url);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(Object.keys(res.body).sort()).toEqual(["apiVersion", "error"]);
  expect(res.body.error.code).toBe(code);
  return res.body.error;
}
const ids = (peers: Array<{ toolId: string }>) => peers.map((p) => p.toolId);

describe("(a) score rose while rank fell", () => {
  it("compare_rank reports scoreDelta > 0 and placesGained < 0 together", async () => {
    const change = await ok("compare_rank", compareUrl(ID.T, NOV, DEC));
    expect(change).toMatchObject({ status: "compared", scoreDelta: 5, placesGained: -1, methodChanged: false, from: { rank: 2, score: 70 }, to: { rank: 3, score: 75 } });
    expect(change.links.evidence).toBe(`${V1}/changes/${change.changeId}/evidence`);
  });

  it("get_evidence names the peers that passed it and reconciles them exactly to the rank change", async () => {
    const { changeId } = await ok("compare_rank", compareUrl(ID.T, NOV, DEC));
    const ev = await ok("get_evidence", `${V1}/changes/${changeId}/evidence`);
    expect(ids(ev.aheadBefore)).toEqual([ID.A]);
    expect(ids(ev.aheadAfter)).toEqual([ID.B, ID.N]);
    expect(ev.joinedAhead.map((p: any) => [p.toolId, p.reason])).toEqual([[ID.B, "passed_tool"], [ID.N, "new_on_board"]]);
    expect(ev.leftAhead.map((p: any) => [p.toolId, p.reason])).toEqual([[ID.A, "passed_by_tool"]]);
    expect(ev.crossings.find((p: any) => p.toolId === ID.B)).toMatchObject({ direction: "passed_tool", before: { rank: 3, score: 60 }, after: { rank: 1, score: 90 } });
    expect(ev.reconciliation).toMatchObject({ placesGained: -1, leftAheadCount: 1, joinedAheadCount: 2 });
    expect(ev.reconciliation.leftAheadCount - ev.reconciliation.joinedAheadCount).toBe(ev.placesGained);
    expect(ev.aheadAfter.length - ev.aheadBefore.length).toBe(ev.to.rank - ev.from.rank);
    expect(ev).toMatchObject({ peerCoverage: "complete", factorHistory: "unavailable", checks: { ok: true } });
    expect(ev.checks.passed).toEqual(expect.arrayContaining(["uniqueToolIds", "rankMatchesAhead", "deltaMatchesAhead", "deltaMatchesCrossings"]));
  });

  it("the change id still resolves after the tool is renamed (stable toolId)", async () => {
    const { changeId } = await ok("compare_rank", compareUrl(ID.T, NOV, DEC));
    Object.assign(store.tools.find((t) => t.id === ID.T)!, { name: "Tool T Renamed", slug: "t-renamed" });
    const ev = await ok("get_evidence", `${V1}/changes/${changeId}/evidence`);
    expect(ev).toMatchObject({ placesGained: -1, scoreDelta: 5 });
  });
});

describe("(b) ties", () => {
  it("identical stored scores are reported in ties[], published order kept, tie rule labelled inferred, no per-pair claim", async () => {
    const change = await ok("compare_rank", compareUrl(ID.T, NOV, DEC));
    expect(change.ties.to).toEqual([{ toolId: ID.D, slug: "d-tool", name: "Tool D", rank: 4, score: 75 }]);
    expect(change.ties.from).toEqual([]);
    const board = await ok("list_entries", `${V1}/snapshots/${DEC}/entries`);
    // D's tool id sorts before T's; the published order (T, then D) is kept.
    expect(board.items.slice(2, 4).map((e: any) => [e.toolId, e.rank, e.score])).toEqual([[ID.T, 3, 75], [ID.D, 4, 75]]);
    expect(board.snapshot.tieRule).toMatchObject({ name: "v7.10-position-then-tool-id", source: "inferred_from_algorithm_version" });
    const ev = await ok("get_evidence", `${V1}/changes/${change.changeId}/evidence`);
    expect(ev.ties.note).toMatch(/no tie-breaker is claimed/);
    expect(JSON.stringify(ev)).not.toMatch(/tieBreaker"|brokenBy|decidedBy/);
    // The tied peer ranked below is not ahead.
    expect(ids(ev.aheadAfter)).not.toContain(ID.D);
  });
});

describe("(c) missing evidence vs zero", () => {
  it("a stored factor 0 is stored with value 0; an absent factor is missing with no value; the overall score is exact", async () => {
    const { changeId } = await ok("compare_rank", compareUrl(ID.T, NOV, DEC));
    const ev = await ok("get_evidence", `${V1}/changes/${changeId}/evidence`);
    expect(ev.factors.from.values.agenticCapability).toEqual({ status: "stored", value: 0 });
    expect(ev.factors.from.values.innovation).toEqual({ status: "missing", value: null, reason: "not_in_snapshot" });
    expect(ev.factors.to.values.innovation).toEqual({ status: "stored", value: 50 });
    expect(ev.factors.deltas).toMatchObject({ agenticCapability: 10, innovation: null, technicalPerformance: 0, marketTraction: null });
    expect([ev.from.score, ev.to.score]).toEqual([70, 75]);
  });
});

describe("(d) incompatible comparisons", () => {
  it("another methodology version: methodChanged true, scoreDelta null, rank movement still given", async () => {
    const change = await ok("compare_rank", compareUrl(ID.T, OCT, DEC));
    expect(change).toMatchObject({ status: "compared", methodChanged: true, scoreDelta: null, placesGained: -2, from: { profileSet: "v8.0" }, to: { profileSet: "v8.1" } });
    expect(change.methodNote).toMatch(/v8\.0.*v8\.1/);
    const ev = await ok("get_evidence", `${V1}/changes/${change.changeId}/evidence`);
    expect(ev.factors.deltas.agenticCapability).toBeNull();
  });

  it("another list: status list_changed, both observations, no deltas", async () => {
    const change = await ok("compare_rank", compareUrl(ID.T, MODEL, DEC));
    expect(change).toMatchObject({ status: "list_changed", placesGained: null, scoreDelta: null, from: { list: "model", present: false }, to: { list: "harness", present: true } });
  });

  it("a new entrant and a dropped tool have null movement", async () => {
    expect(await ok("compare_rank", compareUrl(ID.N, NOV, DEC))).toMatchObject({ status: "new_entrant", placesGained: null, scoreDelta: null, from: { present: false, rank: null } });
    expect(await ok("compare_rank", compareUrl(ID.E, NOV, DEC))).toMatchObject({ status: "dropped", placesGained: null, scoreDelta: null, to: { present: false, rank: null } });
  });

  it("from after to is allowed and echoes both publish times (R15)", async () => {
    const change = await ok("compare_rank", compareUrl(ID.T, DEC, NOV));
    expect(change).toMatchObject({ placesGained: 1, scoreDelta: -5, from: { period: "2026-12" }, to: { period: "2026-11" } });
    expect(change.from.publishedAt > change.to.publishedAt).toBe(true);
  });

  it.each([
    [() => compareUrl(ID.T, DEC, DEC), 400, "same_snapshot"],
    [() => compareUrl(ID.T, MODEL, DEC, "model"), 400, "list_mismatch"],
    [() => `${V1}/changes?list=harness&toolId=${ID.T}&from=${NOV}`, 400, "missing_param"],
    [() => compareUrl("t", NOV, DEC), 400, "bad_tool_id"],
    [() => compareUrl(ID.T, "nov", DEC), 400, "bad_snapshot_id"],
    [() => compareUrl(ID.T, NOV, DEC, "combined"), 400, "unknown_list"],
    [() => compareUrl(ID.T, NOV, uuid(999)), 404, "snapshot_not_found"],
    [() => compareUrl(uuid(998), NOV, DEC), 404, "tool_not_found"],
    [() => compareUrl(ID.LONE, NOV, DEC), 409, "tool_absent_both"],
  ])("case %# is %i %s", async (url, status, code) => {
    await fails(url(), status, code);
  });

  it("a republished (removed) snapshot id makes its change 404 snapshot_not_found, not another board", async () => {
    const { changeId } = await ok("compare_rank", compareUrl(ID.T, NOV, DEC));
    store.snapshots = store.snapshots.filter((s) => s.id !== NOV);
    expect((await fails(`${V1}/changes/${changeId}/evidence`, 404, "snapshot_not_found")).details.supersedes).toBeNull();
  });

  it("a malformed change id is 400 bad_change_id", async () => {
    await fails(`${V1}/changes/not-a-change/evidence`, 400, "bad_change_id");
  });
});

describe("(e) evidence consistency failure", () => {
  it("a board that does not reconcile (a tool listed twice) is 500 evidence_inconsistent with no explanation", async () => {
    const change = await ok("compare_rank", compareUrl(ID.T, BROKEN, DEC));
    const error = await fails(`${V1}/changes/${change.changeId}/evidence`, 500, "evidence_inconsistent");
    expect(error.details.failed).toContain("uniqueToolIds");
    expect(Object.keys(error.details).sort()).toEqual(["failed", "from", "to"]);
  });
});
