import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ai-T25: the semantic API v1 read operations, through the real route handlers.
 *
 * Why: each operation must answer from the same stored rows as the conventional API, with
 *   exact stored values, stable ids, snapshot-bound paging and one error shape.
 * What: an in-memory store (`fixtures/semantic-store-t25.ts`) backs both repositories;
 *   `semanticGet()` calls the route exports. Covers list_boards, list_snapshots (+current),
 *   list_entries (paging, cursor binding), the board parity with `/api/rankings?list=X`,
 *   get_entry (ties, missing vs zero, absence reasons), get_method, find_tool (ambiguous
 *   names, aliases, former names, redirects), and the error cases. Every 200 body is parsed
 *   with its operation's output schema.
 * Test: `npx vitest run tests/unit/semantic-api-t25.test.ts`. No database, no network.
 */

const db = vi.hoisted(() => ({ available: true }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn, revalidateTag: () => {}, revalidatePath: () => {} }));
vi.mock("../../lib/db/connection", () => ({ getDb: () => (db.available ? {} : null) }));
vi.mock("../../lib/db/repositories/rankings.repository", async () => (await import("./fixtures/semantic-store-t25")).rankingsModule());
vi.mock("../../lib/db/repositories/tools.repository", async () => (await import("./fixtures/semantic-store-t25")).toolsModule());

import { GET as rankingsGET } from "../../app/api/rankings/route";
import { loadCheckedInScoringProfiles } from "../../lib/scoring-profiles";
import { ResponseSchemas } from "../../lib/semantic/schemas";
import { addSnapshot, addTool, CODING_METRIC, resetStore, store, uuid } from "./fixtures/semantic-store-t25";
import { semanticGet } from "./helpers/semantic-client-t25";

const V1 = "/api/semantic/v1";
const H_NOV = uuid(101);
const H_DEC = uuid(102);
const MODEL = uuid(201);
const PROD = uuid(301);
const COMBINED = uuid(901);

function seed() {
  resetStore();
  const h = [1, 2, 3, 4].map((n) => addTool({ id: uuid(n), slug: `h${n}-slug`, name: `Harness ${n}`, kind: "harness" }));
  const noindex = addTool({ id: uuid(5), slug: "anthropic", name: "Anthropic", kind: "harness" });
  const other = addTool({ id: uuid(31), slug: "o1-slug", name: "Other 1", kind: "other" });
  const m1 = addTool({ id: uuid(11), slug: "m1-slug", name: "Model 1", kind: "model", data: { ...CODING_METRIC } });
  const m2 = addTool({ id: uuid(12), slug: "m2-slug", name: "Model 2", kind: "model", data: { ...CODING_METRIC } });
  const m3 = addTool({ id: uuid(13), slug: "m3-slug", name: "Model 3", kind: "model" });
  const p = [1, 2].map((n) => addTool({ id: uuid(20 + n), slug: `p${n}-slug`, name: `Productivity ${n}`, kind: "productivity" }));
  addSnapshot({ id: H_NOV, list: "harness", period: "2026-11", version: "8.0", entries: [{ tool: h[0]!, rank: 1, score: 88 }, { tool: h[1]!, rank: 2, score: 84 }] });
  addSnapshot({
    id: H_DEC, list: "harness", period: "2026-12", version: "8.1", current: true,
    entries: [
      { tool: h[1]!, rank: 1, score: 90, previous: 2, factors: { agenticCapability: 0, innovation: 60 } },
      { tool: h[0]!, rank: 2, score: 85, previous: 1 },
      { tool: h[2]!, rank: 3, score: 85 },
      { tool: noindex, rank: 4, score: 80 },
      { tool: h[3]!, rank: 5 }, // no stored score
      { tool: other, rank: 6, score: 60 },
    ],
  });
  addSnapshot({ id: MODEL, list: "model", period: "2026-12", current: true, entries: [{ tool: m3, rank: 1, score: 95 }, { tool: m1, rank: 2, score: 90 }, { tool: m2, rank: 3, score: 0 }] });
  addSnapshot({ id: PROD, list: "productivity", period: "2026-12", current: true, entries: [{ tool: p[0]!, rank: 1, score: 75 }, { tool: p[1]!, rank: 2, score: 74 }] });
  addSnapshot({ id: COMBINED, list: "combined", period: "2026-10", version: "7.10", current: true, entries: [{ tool: h[0]!, rank: 1, score: 91 }] });
}

beforeEach(() => {
  seed();
  db.available = true;
  vi.stubEnv("NODE_ENV", "production");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A 200 whose body parses with the operation's output schema. */
async function ok(op: keyof typeof ResponseSchemas, url: string) {
  const res = await semanticGet(url);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return ResponseSchemas[op].parse(res.body) as any;
}
async function fails(url: string, status: number, code: string) {
  const res = await semanticGet(url);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(Object.keys(res.body).sort()).toEqual(["apiVersion", "error"]);
  expect(res.body.error.code).toBe(code);
  expect(typeof res.body.error.message).toBe("string");
  return res.body.error;
}

describe("list_boards and snapshots", () => {
  it("list_boards reports every list with its rules, visibility and current snapshot", async () => {
    const body = await ok("list_boards", `${V1}/lists`);
    const byList = Object.fromEntries(body.items.map((i: any) => [i.list, i]));
    expect(Object.keys(byList)).toEqual(["harness", "model", "productivity"]);
    expect(byList.harness).toMatchObject({ entryCount: 4, path: "/rankings", visible: true, currentSnapshot: { id: H_DEC, profileSet: "v8.1" } });
    // R8: the models page shows once a metric row exists; the list is served either way.
    expect(byList.model).toMatchObject({ entryCount: 2, visible: true, metricsPending: true });
    expect(byList.productivity.provisional.value).toBe(true);
    expect(byList.productivity.provisional.note).toMatch(/D44/);
  });

  it("list_snapshots lists per-list snapshots newest first, filters a period, pages, and never lists combined rows", async () => {
    const all = await ok("list_snapshots", `${V1}/lists/coding-harnesses/snapshots`);
    expect(all.items.map((s: any) => [s.id, s.period, s.isCurrent])).toEqual([[H_DEC, "2026-12", true], [H_NOV, "2026-11", false]]);
    expect(all.items[0]).toMatchObject({ supersedes: null, engine: { recorded: false }, tieRule: { source: "inferred_from_algorithm_version" } });
    expect((await ok("list_snapshots", `${V1}/lists/harness/snapshots?period=2026-11`)).items.map((s: any) => s.id)).toEqual([H_NOV]);
    const first = await ok("list_snapshots", `${V1}/lists/harness/snapshots?limit=1`);
    expect(first.items.map((s: any) => s.id)).toEqual([H_DEC]);
    const second = await ok("list_snapshots", `${V1}/lists/harness/snapshots?limit=1&cursor=${first.nextCursor}`);
    expect(second).toMatchObject({ items: [{ id: H_NOV }], nextCursor: null });
  });

  it("get_current_snapshot resolves latest once; a list with none is 404 no_current_snapshot", async () => {
    expect((await ok("get_current_snapshot", `${V1}/lists/models/snapshots/current`)).snapshot.id).toBe(MODEL);
    store.snapshots = store.snapshots.filter((s) => s.list !== "productivity");
    await fails(`${V1}/lists/productivity/snapshots/current`, 404, "no_current_snapshot");
  });

  it.each([
    [`${V1}/lists/combined/snapshots`, 400, "unknown_list"],
    [`${V1}/lists/harness/snapshots?period=2026-13`, 400, "bad_period"],
    [`${V1}/lists/harness/snapshots?limit=0`, 400, "bad_param"],
  ])("%s is %i %s", async (url, status, code) => {
    const error = await fails(url, status, code);
    if (code === "unknown_list") expect(error.details.lists).toEqual(["harness", "model", "productivity"]);
  });
});

describe("list_entries: board, paging and parity with /api/rankings", () => {
  it("pages the board in board order; the cursor is bound to the snapshot and the query", async () => {
    const page1 = await ok("list_entries", `${V1}/snapshots/${H_DEC}/entries?limit=2`);
    expect(page1).toMatchObject({ entryCount: 4, basis: "board_view_current_rules", snapshot: { id: H_DEC } });
    expect(page1.items.map((e: any) => e.rank)).toEqual([1, 2]);
    const page2 = await ok("list_entries", `${V1}/snapshots/${H_DEC}/entries?limit=2&cursor=${page1.nextCursor}`);
    expect(page2.items.map((e: any) => [e.slug, e.rank])).toEqual([["h3-slug", 3], ["h4-slug", 4]]);
    expect(page2.nextCursor).toBeNull();
    await fails(`${V1}/snapshots/${H_NOV}/entries?limit=2&cursor=${page1.nextCursor}`, 400, "bad_cursor");
    await fails(`${V1}/snapshots/${H_DEC}/entries?limit=3&cursor=${page1.nextCursor}`, 400, "bad_cursor");
  });

  it.each(["harness", "model", "productivity"])("the %s board equals /api/rankings?list= row for row", async (list) => {
    const conventional = await (await rankingsGET(new Request(`https://example.test/api/rankings?list=${list}`))).json();
    const current = await ok("get_current_snapshot", `${V1}/lists/${list}/snapshots/current`);
    const semantic = await ok("list_entries", `${V1}/snapshots/${current.snapshot.id}/entries?limit=200`);
    const board = await ok("get_current_board", `${V1}/lists/${list}/board`);
    expect(board.snapshotId).toBe(current.snapshot.id);
    expect(board.entries).toEqual(semantic.items);
    expect(board.rankings).toEqual(conventional.rankings);
    const { loadListBoard } = await import("../../lib/rankings/list-board");
    expect(await loadListBoard(list as "model" | "harness" | "productivity")).toEqual({
      rankings: board.rankings, meta: board.meta, header: board.header,
    });
    expect(semantic.items.length).toBeGreaterThan(0);
    expect(semantic.items.map((e: any) => [e.toolId, e.slug, e.rank, e.tier, e.movement.previousRank, e.movement.rankChange])).toEqual(
      conventional.rankings.map((r: any) => [r.tool.id, r.tool.slug, r.rank, r.tier, r.previousRank, r.rankChange])
    );
  });

  it("reads the stored score exactly: 0 stays 0 and an absent score is missing, where the conventional row coerces both to 0", async () => {
    const harness = await ok("list_entries", `${V1}/snapshots/${H_DEC}/entries`);
    expect(harness.items.find((e: any) => e.slug === "h4-slug")).toMatchObject({ score: null, scoreStatus: "missing", publishedRank: 5, rank: 4 });
    const model = await ok("list_entries", `${V1}/snapshots/${MODEL}/entries`);
    expect(model.items.find((e: any) => e.slug === "m2-slug")).toMatchObject({ score: 0, scoreStatus: "stored" });
    const conventional = await (await rankingsGET(new Request("https://example.test/api/rankings"))).json();
    expect(conventional.rankings.find((r: any) => r.tool.slug === "h4-slug").total_score).toBe(0);
  });

  it.each([
    [`${V1}/snapshots/not-a-uuid/entries`, 400, "bad_snapshot_id"],
    [`${V1}/snapshots/${uuid(999)}/entries`, 404, "snapshot_not_found"],
    [`${V1}/snapshots/${COMBINED}/entries`, 404, "snapshot_not_found"],
    [`${V1}/snapshots/${H_DEC}/entries?cursor=garbage`, 400, "bad_cursor"],
  ])("%s is %i %s", async (url, status, code) => {
    const error = await fails(url, status, code);
    if (code === "snapshot_not_found") expect(error.details.supersedes).toBeNull();
  });
});

describe("get_entry and get_method", () => {
  it("reports ties by identical stored score, keeps published order, and labels the tie rule as inferred", async () => {
    const body = await ok("get_entry", `${V1}/snapshots/${H_DEC}/entries/${uuid(1)}`);
    expect(body.entry).toMatchObject({ slug: "h1-slug", rank: 2, score: 85 });
    expect(body.ties).toEqual([{ toolId: uuid(3), slug: "h3-slug", name: "Harness 3", rank: 3, score: 85 }]);
    expect(body.tieNote).toMatch(/not claimed/);
    expect(body.snapshot.tieRule).toMatchObject({ name: "v7.10-position-then-tool-id", source: "inferred_from_algorithm_version" });
    expect(body.peers).toEqual({ aheadCount: 1, behindCount: 2, entryCount: 4 });
  });

  it("a stored factor of 0 is stored 0; an absent factor is missing with no value; nothing is derived", async () => {
    const { factors } = await ok("get_entry", `${V1}/snapshots/${H_DEC}/entries/${uuid(2)}`);
    expect(factors.values.agenticCapability).toEqual({ status: "stored", value: 0 });
    expect(factors.values.innovation).toEqual({ status: "stored", value: 60 });
    expect(factors.values.marketTraction).toEqual({ status: "missing", value: null, reason: "not_in_snapshot" });
    expect(factors).toMatchObject({ basis: "factor_scores_only", observations: "unavailable" });
  });

  it.each([
    [uuid(5), "noindex"],
    [uuid(31), "tool_not_in_list"],
    [uuid(12), "not_in_snapshot"],
  ])("an entry the harness board does not show (%s) is 404 with reason %s", async (toolId, reason) => {
    expect((await fails(`${V1}/snapshots/${H_DEC}/entries/${toolId}`, 404, "entry_not_found")).details.reason).toBe(reason);
  });

  it("an unmeasured model on the model board is 404 gated_unmeasured; a bad tool id is 400", async () => {
    expect((await fails(`${V1}/snapshots/${MODEL}/entries/${uuid(13)}`, 404, "entry_not_found")).details.reason).toBe("gated_unmeasured");
    await fails(`${V1}/snapshots/${MODEL}/entries/m1`, 400, "bad_tool_id");
  });

  it("get_method returns the snapshot's own profile weights, the inferred tie rule, and no engine version", async () => {
    const body = await ok("get_method", `${V1}/snapshots/${H_DEC}/method`);
    const config = loadCheckedInScoringProfiles();
    expect(body).toMatchObject({ profileSet: "v8.1", profile: "harness", status: "active", scale: "0-100", engine: { recorded: false } });
    expect(body.weights).toEqual(config.profileSets["v8.1"]!.profiles["harness"]!.weights);
    expect((await ok("get_method", `${V1}/snapshots/${PROD}/method`)).provisional).toMatchObject({ value: true, publicNote: true });
    expect((await ok("get_method", `${V1}/snapshots/${H_NOV}/method`)).profileSet).toBe("v8.0");
  });

  it("get_method for an algorithm version naming no profile set says so", async () => {
    store.snapshots.find((s) => s.id === H_NOV)!.algorithm_version = "1.0";
    expect(await ok("get_method", `${V1}/snapshots/${H_NOV}/method`)).toMatchObject({ status: "unknown_profile_set", weights: null, profile: null });
  });
});

describe("find_tool", () => {
  beforeEach(() => {
    addTool({ id: uuid(41), slug: "cursor", name: "Cursor", kind: "harness" });
    addTool({ id: uuid(42), slug: "cursor-agent", name: "Cursor", kind: "productivity" });
    addTool({ id: uuid(43), slug: "openai-codex", name: "OpenAI Codex", kind: "harness" });
    addTool({ id: uuid(44), slug: "claude-artifacts", name: "Claude.AI", kind: "productivity" });
    addTool({ id: uuid(45), slug: "old-row", name: "Old Row", kind: "harness", status: "redirect", data: { redirect_to: "h1-slug" } });
  });

  it("a non-unique name returns every candidate with ambiguous true", async () => {
    const body = await ok("find_tool", `${V1}/tools?name=cursor`);
    expect(body.ambiguous).toBe(true);
    expect(body.items.map((i: any) => [i.toolId, i.list, i.matchedBy])).toEqual([[uuid(41), "harness", "slug"], [uuid(42), "productivity", "name"]]);
  });

  it("the list filter narrows the candidates", async () => {
    expect(await ok("find_tool", `${V1}/tools?name=Cursor&list=productivity`)).toMatchObject({ ambiguous: false, items: [{ toolId: uuid(42) }] });
  });

  it.each([
    ["name=codex", uuid(43), "alias", { via: "alias", value: "codex" }],
    ["name=Claude%20Artifacts", uuid(44), "former_name", { via: "former_name", value: "Claude Artifacts" }],
    ["slug=old-row", uuid(1), "slug", { via: "redirect", value: "old-row" }],
    [`toolId=${uuid(2)}`, uuid(2), "id", null],
  ])("%s resolves to its tool (%s, %s)", async (query, toolId, matchedBy, resolvedFrom) => {
    const body = await ok("find_tool", `${V1}/tools?${query}`);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ toolId, matchedBy, resolvedFrom });
    expect(body.ambiguous).toBe(false);
  });

  it("no match is a 200 with no items; no query is 400 missing_param; a bad id is 400 bad_tool_id", async () => {
    expect(await ok("find_tool", `${V1}/tools?name=nothing-like-this`)).toMatchObject({ items: [], ambiguous: false, total: 0 });
    await fails(`${V1}/tools`, 400, "missing_param");
    await fails(`${V1}/tools?toolId=abc`, 400, "bad_tool_id");
  });
});

describe("availability and errors", () => {
  it("no database is 503 db_unavailable in the semantic error shape", async () => {
    db.available = false;
    await fails(`${V1}/lists`, 503, "db_unavailable");
  });

  it("a failed read is 500 internal_error with no detail", async () => {
    store.failing = true;
    const error = await fails(`${V1}/snapshots/${H_DEC}/entries`, 500, "internal_error");
    expect(error.details).toBeUndefined();
  });
});
