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
import { NextResponse } from "next/server";
import { type CacheConfig, setCacheHeaders, WHATS_NEW_SUMMARY_CACHE } from "@/lib/api-cache";
import { carryEdgeHeaders } from "@/lib/semantic/edge-cache";
import { type OperationName, ResponseSchemas } from "@/lib/semantic/schemas";

import { getCurrentBoard } from "./ops/current-board";
import { getSummary, publicResult, readRequest, readUpdates } from "./ops/public-reads";

const slugParam = z.string().min(1).max(300).regex(/^[^/?#]+$/);
const daysParam = z.coerce.number().int().min(1).max(365).default(7);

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
  /**
   * #573: the conventional route this read wraps; unset for snapshot, ranking and other
   * operations, which stay `no-store`. A wrapped read sends, on success, the edge headers of
   * the response `read` returns (`lib/semantic/edge-cache.ts`).
   */
  wraps?: string;
  read?: (input: z.infer<I>) => Promise<Response>;
  /**
   * #573: an operation that reads the store itself but is cached like a conventional route:
   * the edge policy that route also imports, so the two cannot drift.
   */
  sharedEdge?: CacheConfig;
}

type OperationSpec<I extends z.ZodObject> = Omit<Operation<I>, "version" | "method" | "output" | "handler" | "wraps" | "read" | "sharedEdge"> &
  (
    | { handler: Operation<I>["handler"]; sharedEdge?: CacheConfig; wraps?: undefined; read?: undefined }
    | { wraps: string; read: (input: z.infer<I>) => Promise<Response>; handler?: undefined; sharedEdge?: undefined }
  );

const op = <I extends z.ZodObject>(o: OperationSpec<I>): Operation<I> => {
  const operation: Operation<I> = {
    version: "1",
    method: "GET",
    output: ResponseSchemas[o.name],
    ...o,
    // #573: a wrapped handler reads `operation.read` at call time and carries its edge headers.
    // Only an operation that declares `wraps` or `sharedEdge` ever carries edge headers.
    handler: o.read
      ? async (input) => {
          const response = await operation.read!(input);
          const body = await publicResult(response);
          carryEdgeHeaders(body, response);
          return body;
        }
      : o.sharedEdge
        ? async (input, query) => {
            const body = await o.handler!(input, query);
            carryEdgeHeaders(body, setCacheHeaders(new NextResponse(), "", o.sharedEdge));
            return body;
          }
        : o.handler!,
  };
  return operation;
};

const SIGNS =
  "scoreDelta = to.score - from.score (the tool's own score); placesGained = from.rank - to.rank (positive = moved up; depends on every peer).";

export const OPERATIONS: Readonly<Record<OperationName, Operation>> = {
  get_current_board: op({
    name: "get_current_board",
    path: `${SEMANTIC_V1}/lists/{list}/board`,
    pathParams: ["list"],
    queryParams: ["open"],
    required: ["list"],
    summary: "Current site board. entries hold stored scores and movement, rankings are display rows in the same order with presentation defaults. open=1 renumbers within open weights. Snapshot links always refer to the full list.",
    input: z.object({ list: listParam, open: z.enum(["0", "1"]).default("0") }),
    codes: { list: "unknown_list" },
    handler: async (i) => getCurrentBoard(listId(i.list), i.open === "1"),
  }),
  get_tool_profile: op({
    name: "get_tool_profile",
    path: `${SEMANTIC_V1}/tools/{slug}/profile`,
    pathParams: ["slug"],
    queryParams: [],
    required: ["slug"],
    summary: "Standing, changes and alternatives shown on the tool page. Positive rankDelta means places gained. An unavailable read differs from an unranked tool.",
    input: z.object({ slug: slugParam }),
    codes: {},
    handler: async (i) => (await import("./ops/profile")).getToolProfile(i.slug),
  }),
  get_trends: op({
    name: "get_trends",
    path: `${SEMANTIC_V1}/lists/{list}/trends`,
    pathParams: ["list"],
    queryParams: ["months"],
    required: ["list"],
    summary: "Top-ten history, with each period marked list or combined. Use first_list_period to distinguish older combined rankings.",
    input: z.object({ list: listParam, months: z.union([z.literal("all"), z.coerce.number().int().positive().max(1200)]).default("all") }),
    codes: { list: "unknown_list" },
    wraps: "/api/rankings/trending",
    read: async (i) => (await import("@/app/api/rankings/trending/route")).GET(readRequest({ list: listId(i.list), months: i.months })),
  }),
  list_tools: op({
    name: "list_tools",
    path: `${SEMANTIC_V1}/directory`,
    pathParams: [],
    queryParams: [],
    required: [],
    summary: "Active listed tools with descriptions and links. Directory scoring is separate from published board rank. Use slug with get_tool_profile.",
    input: z.object({}),
    codes: {},
    wraps: "/api/tools",
    read: async () => (await import("@/app/api/tools/route")).GET(),
  }),
  get_tool_details: op({
    name: "get_tool_details",
    path: `${SEMANTIC_V1}/tools/{slug}/details`,
    pathParams: ["slug"],
    queryParams: [],
    required: ["slug"],
    summary: "Tool description, links, display metrics and related news. For stored factor values use get_entry.",
    input: z.object({ slug: slugParam }),
    codes: {},
    wraps: "/api/tools/[slug]/json",
    read: async (i) => (await import("@/app/api/tools/[slug]/json/route")).GET(readRequest(), { params: Promise.resolve({ slug: i.slug }) }),
  }),
  recent_tools: op({
    name: "recent_tools",
    path: `${SEMANTIC_V1}/directory/recent`,
    pathParams: [],
    queryParams: ["days"],
    required: [],
    summary: "Up to ten active tools ordered by latest update in the past days.",
    input: z.object({ days: daysParam }),
    codes: {},
    wraps: "/api/tools/recent-updates",
    read: async (i) => (await import("@/app/api/tools/recent-updates/route")).GET(readRequest(i)),
  }),
  list_news: op({
    name: "list_news",
    path: `${SEMANTIC_V1}/news`,
    pathParams: [],
    queryParams: ["limit", "offset"],
    required: [],
    summary: "Published news and related tool tags. Page by offset while hasMore is true.",
    input: z.object({ limit: limit(100, 20), offset: z.coerce.number().int().min(0).max(10000).default(0) }),
    codes: {},
    wraps: "/api/news",
    read: async (i) => (await import("@/app/api/news/route")).GET(readRequest(i)),
  }),
  recent_news: op({
    name: "recent_news",
    path: `${SEMANTIC_V1}/news/recent`,
    pathParams: [],
    queryParams: ["days", "limit"],
    required: [],
    summary: "Recent news in the requested day window, newest first.",
    input: z.object({ days: daysParam, limit: limit(100, 10) }),
    codes: {},
    wraps: "/api/news/recent",
    read: async (i) => (await import("@/app/api/news/recent/route")).GET(readRequest(i)),
  }),
  get_article: op({
    name: "get_article",
    path: `${SEMANTIC_V1}/news/{slug}/article`,
    pathParams: ["slug"],
    queryParams: [],
    required: ["slug"],
    summary: "Published article by slug and associated tools.",
    input: z.object({ slug: slugParam }),
    codes: {},
    handler: async (i) => (await import("./ops/article")).getArticle(i.slug),
  }),
  get_updates: op({
    name: "get_updates",
    path: `${SEMANTIC_V1}/updates`,
    pathParams: [],
    queryParams: ["days"],
    required: [],
    summary: "Chronological news, tool and platform updates. Check _sources and _degraded for unavailable sources.",
    input: z.object({ days: daysParam }),
    codes: {},
    wraps: "/api/whats-new",
    read: (i) => readUpdates(i.days),
  }),
  get_summary: op({
    name: "get_summary",
    path: `${SEMANTIC_V1}/updates/summary`,
    pathParams: [],
    queryParams: [],
    required: [],
    summary: "Latest stored monthly summary, with period and version. No generation.",
    input: z.object({}),
    codes: {},
    handler: getSummary,
    sharedEdge: WHATS_NEW_SUMMARY_CACHE, // the /api/whats-new/summary route's policy
  }),
  get_editorial: op({
    name: "get_editorial",
    path: `${SEMANTIC_V1}/editorial`,
    pathParams: [],
    queryParams: [],
    required: [],
    summary: "Current stored State of AI editorial with month and year.",
    input: z.object({}),
    codes: {},
    wraps: "/api/state-of-ai/current",
    read: async () => (await import("@/app/api/state-of-ai/current/route")).GET(),
  }),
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
