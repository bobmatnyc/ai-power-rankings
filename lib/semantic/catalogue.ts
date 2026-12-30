/**
 * Discovery documents of the semantic API (ai-T25).
 *
 * Why: a caller (often an agent) learns what it can ask, with which inputs, and what each
 *   field means from the API itself, not from guessed URLs or prose elsewhere.
 * What: `rootDocument()` lists the API versions (`GET /api/semantic`). `v1Catalogue()` is
 *   generated from `OPERATIONS` only: per operation its name, version, method, RFC 6570
 *   href template, path and query params, required inputs, summary, and JSON Schemas of
 *   its input (`z.toJSONSchema`, input side) and output. It adds the conventions every
 *   operation shares (errors, paging, score vs rank, ties, missing vs zero, incompatible
 *   comparisons) and the conventional routes the API runs beside.
 * Test: `tests/unit/semantic-catalogue-t25.test.ts`.
 */
import { z } from "zod";
import { API_VERSION } from "@/lib/semantic/errors";
import { SEMANTIC_ROOT, SEMANTIC_V1 } from "@/lib/semantic/links";
import { hrefTemplate, OPERATIONS } from "@/lib/semantic/registry";

export function rootDocument() {
  return {
    name: "AI Power Rankings semantic API",
    versions: [{ version: API_VERSION, href: SEMANTIC_V1, status: "current" }],
    links: { self: SEMANTIC_ROOT, current: SEMANTIC_V1 },
  };
}

export const CONVENTIONS = {
  errors: "Errors are {error:{code,message,details?}} with HTTP 400/404/409/500/503. Every error is Cache-Control: no-store. A success is no-store too, except these reads of a conventional route: list_tools, get_tool_details, recent_tools, list_news, recent_news, get_updates, get_summary, get_editorial, get_trends. Each sends the Cache-Control of the route it wraps (a shared cache may keep it for that time) and no-store when that route sends none. A caller's query string selects its own cached entry. Snapshot and ranking operations are always no-store.",
  paging: "Collections return items and nextCursor. A cursor is bound to its snapshot (or collection) and query; another one is 400 bad_cursor.",
  snapshots:
    "A snapshot is one per-list publication. Resolve the current one once (get_current_snapshot) and carry its id. A republish of a period replaces its id (old id: 404 snapshot_not_found, supersedes null).",
  scoreVsRank:
    "score is the tool's own value (0-100, as stored). rank depends on every peer on the board (1 = best). rank is the board view the site shows; publishedRank is the stored rank. scoreDelta = to.score - from.score; placesGained = from.rank - to.rank (positive = moved up).",
  ties: "ties lists entries with an identical stored score. Published order is kept. The tie rule is inferred from the algorithm version (source: inferred_from_algorithm_version); no per-pair tie-breaker is claimed.",
  missingVsZero:
    'A stored factor of 0 is {status:"stored",value:0}. An absent factor is {status:"missing",value:null,reason:"not_in_snapshot"}. Neither is coerced, and no factor is derived. A stored factor is a computed factor score, not the underlying observation.',
  incompatible:
    'Another method (algorithm version) gives methodChanged true and scoreDelta null; rank movement is still given. Another list gives status "list_changed" with no deltas. A tool absent from one side gives status new_entrant or dropped with null movement. The same snapshot twice is 400 same_snapshot.',
  basis: "Boards apply the site's current visibility rules to the stored rows (basis: board_view_current_rules).",
  versioning: "Fields may be added within v1. Removing a field or changing its meaning is v2.",
} as const;

/** The conventional routes, unchanged, that serve the same data in their own shapes. */
export const CONVENTIONAL_ROUTES = {
  rankings: "/api/rankings{?list}",
  current: "/api/rankings/current{?list}",
  trending: "/api/rankings/trending{?list,months}",
  tools: "/api/tools",
  tool: "/api/tools/{slug}/json",
} as const;

export function v1Catalogue() {
  const operations = Object.fromEntries(
    Object.values(OPERATIONS).map((o) => [
      o.name,
      {
        name: o.name,
        version: o.version,
        method: o.method,
        href: hrefTemplate(o),
        pathParams: o.pathParams,
        queryParams: o.queryParams,
        required: o.required,
        summary: o.summary,
        inputSchema: z.toJSONSchema(o.input, { io: "input" }),
        outputSchema: z.toJSONSchema(o.output),
      },
    ])
  );
  return { name: "AI Power Rankings semantic API", version: API_VERSION, operations, conventions: CONVENTIONS, conventional: CONVENTIONAL_ROUTES };
}
