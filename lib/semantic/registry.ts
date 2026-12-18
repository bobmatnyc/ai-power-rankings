/**
 * The one registry of semantic API v1 operations (ai-T25).
 *
 * Why: the catalogue, the input validation and the route handlers must describe the same
 *   operations; a second list drifts. Each entry is also the shape an MCP tool list needs
 *   (name, description, input schema, handler), so an MCP adapter later is mechanical (R14).
 * What: `OPERATIONS` maps each operation name to its version, method, path template, query
 *   parameters, required inputs, summary, zod input schema (path and query together), output
 *   schema (`ResponseSchemas`), per-field error codes, and handler. `hrefTemplate()` renders
 *   the RFC 6570 URL template the catalogue advertises.
 * Test: `tests/unit/semantic-catalogue-t25.test.ts` (registry, catalogue and route files agree).
 */
import { z } from "zod";
import { parseRankingListParam, type RankingList } from "@/lib/rankings/lists";
import type { SemanticErrorCode } from "@/lib/semantic/errors";
import { SEMANTIC_V1 } from "@/lib/semantic/links";
import { compareRank, getEvidence } from "@/lib/semantic/ops/changes";
import { getEntry, getMethod, listEntries } from "@/lib/semantic/ops/entries";
import { currentSnapshot, LIST_VALUES, listBoards, listSnapshots } from "@/lib/semantic/ops/lists";
import { findTool } from "@/lib/semantic/ops/tools";
import { type OperationName, ResponseSchemas } from "@/lib/semantic/schemas";

const uuid = (what: string) =>
  z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    .describe(what);
const listParam = z.enum(LIST_VALUES).describe("List id (harness, model, productivity) or its URL slug.");
const limit = (max: number, fallback: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback).describe(`Page size, 1-${max} (default ${fallback}).`);
const cursor = z.string().min(1).describe("nextCursor from the previous page; bound to the same snapshot and query.");

/** A list param value as its list id; the enum already rejected anything else. */
export const listId = (value: string): RankingList => {
  const parsed = parseRankingListParam(value);
  if (!parsed.ok) throw new Error(`unreachable: ${value} passed the list enum`);
  return parsed.list;
};

export interface Operation<I extends z.ZodObject = z.ZodObject> {
  name: OperationName;
  version: "1";
  method: "GET";
  /** Path under the API host with `{param}` segments. */
  path: string;
  pathParams: readonly string[];
  queryParams: readonly string[];
  required: readonly string[];
  summary: string;
  input: I;
  output: z.ZodType;
  codes: Readonly<Record<string, SemanticErrorCode>>;
  /** `query` holds the raw query strings, for cursor binding. */
  handler: (input: z.infer<I>, query: Record<string, string>) => Promise<Record<string, unknown>>;
}

const op = <I extends z.ZodObject>(o: Omit<Operation<I>, "version" | "method" | "output">): Operation<I> => ({
  version: "1",
  method: "GET",
  output: ResponseSchemas[o.name],
  ...o,
});

const SIGNS =
  "scoreDelta = to.score - from.score (the tool's own score); placesGained = from.rank - to.rank (positive = moved up; depends on every peer).";

export const OPERATIONS: Readonly<Record<OperationName, Operation>> = {
  list_boards: op({
    name: "list_boards",
    path: `${SEMANTIC_V1}/lists`,
    pathParams: [],
    queryParams: [],
    required: [],
    summary: "The ranking lists (harness, model, productivity), each with its rules, visibility and current snapshot.",
    input: z.object({}),
    codes: {},
    handler: () => listBoards(),
  }),
  find_tool: op({
    name: "find_tool",
    path: `${SEMANTIC_V1}/tools`,
    pathParams: [],
    queryParams: ["name", "slug", "toolId", "list", "cursor", "limit"],
    required: [],
    summary:
      "Resolve a tool to its stable toolId by id, slug or name (former slugs, former names, owner-ruled aliases, redirects). Every match is returned; ambiguous is true when more than one tool matches. Give at least one of name, slug, toolId.",
    input: z.object({
      name: z.string().trim().min(1).optional(),
      slug: z.string().trim().min(1).optional(),
      toolId: uuid("Stable tool id (UUID).").optional(),
      list: listParam.optional(),
      cursor: cursor.optional(),
      limit: limit(100, 20),
    }),
    codes: { toolId: "bad_tool_id", list: "unknown_list", cursor: "bad_cursor", limit: "bad_param" },
    handler: (i, query) => findTool({ ...i, list: i.list ? listId(i.list) : undefined, query }),
  }),
  list_snapshots: op({
    name: "list_snapshots",
    path: `${SEMANTIC_V1}/lists/{list}/snapshots`,
    pathParams: ["list"],
    queryParams: ["period", "cursor", "limit"],
    required: ["list"],
    summary: "A list's published snapshots, newest first. Legacy combined rows are not snapshots of any list.",
    input: z.object({
      list: listParam,
      period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe("YYYY-MM").optional(),
      cursor: cursor.optional(),
      limit: limit(100, 24),
    }),
    codes: { list: "unknown_list", period: "bad_period", cursor: "bad_cursor", limit: "bad_param" },
    handler: (i, query) => listSnapshots({ list: listId(i.list), period: i.period, limit: i.limit, query }),
  }),
  get_current_snapshot: op({
    name: "get_current_snapshot",
    path: `${SEMANTIC_V1}/lists/{list}/snapshots/current`,
    pathParams: ["list"],
    queryParams: [],
    required: ["list"],
    summary: "Resolve 'latest' once: the list's current snapshot. Carry its id through every later call.",
    input: z.object({ list: listParam }),
    codes: { list: "unknown_list" },
    handler: (i) => currentSnapshot({ list: listId(i.list) }),
  }),
  list_entries: op({
    name: "list_entries",
    path: `${SEMANTIC_V1}/snapshots/{id}/entries`,
    pathParams: ["id"],
    queryParams: ["cursor", "limit"],
    required: ["id"],
    summary:
      "One snapshot's board in board order: rank (what the site shows, current rules) and publishedRank (as stored), the exact stored score, tier and movement.",
    input: z.object({ id: uuid("Snapshot id."), cursor: cursor.optional(), limit: limit(200, 50) }),
    codes: { id: "bad_snapshot_id", cursor: "bad_cursor", limit: "bad_param" },
    handler: (i, query) => listEntries({ id: i.id, limit: i.limit, query }),
  }),
  get_entry: op({
    name: "get_entry",
    path: `${SEMANTIC_V1}/snapshots/{id}/entries/{toolId}`,
    pathParams: ["id", "toolId"],
    queryParams: [],
    required: ["id", "toolId"],
    summary:
      "One tool's entry in one snapshot: peers counted over the whole board, ties (identical stored score), and each factor as stored or missing (a stored 0 is a value).",
    input: z.object({ id: uuid("Snapshot id."), toolId: uuid("Stable tool id.") }),
    codes: { id: "bad_snapshot_id", toolId: "bad_tool_id" },
    handler: (i) => getEntry(i),
  }),
  get_method: op({
    name: "get_method",
    path: `${SEMANTIC_V1}/snapshots/{id}/method`,
    pathParams: ["id"],
    queryParams: [],
    required: ["id"],
    summary: "The method a snapshot was published with: its profile weights, scale, tier scheme, inferred tie rule; the engine version is not recorded.",
    input: z.object({ id: uuid("Snapshot id.") }),
    codes: { id: "bad_snapshot_id" },
    handler: (i) => getMethod(i),
  }),
  compare_rank: op({
    name: "compare_rank",
    path: `${SEMANTIC_V1}/changes`,
    pathParams: [],
    queryParams: ["list", "toolId", "from", "to"],
    required: ["list", "toolId", "from", "to"],
    summary: `Compare one tool across two snapshots of a list. ${SIGNS} A method change gives scoreDelta null; another list gives status list_changed; a side without the tool gives null movement.`,
    input: z.object({
      list: listParam,
      toolId: uuid("Stable tool id."),
      from: uuid("Earlier (or any) snapshot id."),
      to: uuid("Later (or any) snapshot id; its list must equal list."),
    }),
    codes: { list: "unknown_list", toolId: "bad_tool_id", from: "bad_snapshot_id", to: "bad_snapshot_id" },
    handler: (i) => compareRank({ ...i, list: listId(i.list) }),
  }),
  get_evidence: op({
    name: "get_evidence",
    path: `${SEMANTIC_V1}/changes/{changeId}/evidence`,
    pathParams: ["changeId"],
    queryParams: [],
    required: ["changeId"],
    summary:
      "The peer evidence for a change: who was ahead before and after, who passed the tool or was passed, ties, factor deltas. Checked before it is returned; a failed check is 500 evidence_inconsistent.",
    input: z.object({ changeId: z.string().min(1).describe("changeId from compare_rank.") }),
    codes: { changeId: "bad_change_id" },
    handler: (i) => getEvidence(i),
  }),
};

/** The RFC 6570 template: path plus `{?a,b}` for the query parameters. */
export function hrefTemplate(o: Operation): string {
  return o.queryParams.length ? `${o.path}{?${o.queryParams.join(",")}}` : o.path;
}
