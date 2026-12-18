/**
 * Runs one registered semantic API v1 operation for a route handler (ai-T25).
 *
 * Why: every route stays a one-line call, so validation, error shape, `no-store` and the
 *   database check are the same for every operation and match the catalogue.
 * What: `runOperation(name, request, params)` merges the path params with the query
 *   strings, validates them with the operation's zod input (a missing required input is
 *   400 `missing_param`, an invalid one the operation's code for that field), answers 503
 *   `db_unavailable` when there is no database, runs the handler and renders the body with
 *   `apiVersion`. A `SemanticError` becomes its own status and code; any other error is
 *   logged and answered 500 `internal_error` with no detail.
 * Test: `tests/unit/semantic-api-t25.test.ts`, `tests/unit/semantic-compare-t25.test.ts`.
 */
import type { NextResponse } from "next/server";
import { getDb } from "@/lib/db/connection";
import { loggers } from "@/lib/logger";
import { RANKING_LISTS } from "@/lib/rankings/lists";
import { errorResponse, jsonResponse, SemanticError } from "@/lib/semantic/errors";
import { OPERATIONS } from "@/lib/semantic/registry";
import type { OperationName } from "@/lib/semantic/schemas";

function validationError(name: OperationName, raw: Record<string, string>, issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>) {
  const operation = OPERATIONS[name];
  const missing = operation.required.filter((key) => raw[key] === undefined || raw[key] === "");
  if (missing.length > 0) {
    return new SemanticError("missing_param", 400, `${name} requires ${operation.required.join(", ")}`, { missing });
  }
  const field = String(issues[0]?.path[0] ?? "");
  const code = operation.codes[field] ?? "bad_param";
  return new SemanticError(code, 400, `invalid ${field || "input"}: ${issues[0]?.message ?? "rejected"}`, {
    field,
    ...(code === "unknown_list" ? { lists: [...RANKING_LISTS] } : {}),
  });
}

export async function runOperation(
  name: OperationName,
  request: Request,
  params: Record<string, string> = {}
): Promise<NextResponse> {
  const operation = OPERATIONS[name];
  try {
    const query: Record<string, string> = {};
    new URL(request.url).searchParams.forEach((value, key) => {
      if (operation.queryParams.includes(key)) query[key] = value;
    });
    const raw = { ...query, ...params };
    const parsed = operation.input.safeParse(raw);
    if (!parsed.success) throw validationError(name, raw, parsed.error.issues);
    if (name === "find_tool" && !raw["name"] && !raw["slug"] && !raw["toolId"]) {
      throw new SemanticError("missing_param", 400, "find_tool needs at least one of name, slug, toolId", {
        missing: ["name", "slug", "toolId"],
      });
    }
    if (!getDb()) throw new SemanticError("db_unavailable", 503, "the database is unavailable; try again later");
    return jsonResponse(await operation.handler(parsed.data, query));
  } catch (error) {
    if (error instanceof SemanticError) return errorResponse(error);
    loggers.api.error("semantic API operation failed", {
      operation: name,
      error: error instanceof Error ? error.message : String(error),
    });
    return errorResponse(new SemanticError("internal_error", 500, "the operation failed; try again later"));
  }
}
