/**
 * Errors and JSON responses of the semantic API (ai-T25).
 *
 * Why: a caller (often an agent) branches on a stable error code, not on prose, and the
 *   conventional routes use several error shapes. The semantic API has one.
 * What: `SemanticError(code, status, message, details?)` is thrown by any operation;
 *   `errorResponse()` renders it as `{ apiVersion, error: { code, message, details? } }`.
 *   `jsonResponse()` renders a success body with `apiVersion`. Every error, and every
 *   success except the wrapped reads below, is `Cache-Control: no-store` (R10, #311: the
 *   edge cannot be purged on publish, and a snapshot id can disappear on republish).
 *   #573: a read that wraps a conventional route (`lib/semantic/edge-cache.ts`) sends, on
 *   success, the edge headers the wrapped response itself sent (`Cache-Control`, and
 *   `CDN-Cache-Control` / `Vercel-CDN-Cache-Control` / `Vary` when set); a wrapped route
 *   that sends none or `no-store` gives `no-store`. Snapshot and ranking operations wrap
 *   nothing and stay `no-store`.
 * Test: `tests/unit/semantic-api-t25.test.ts`, `tests/unit/semantic-compare-t25.test.ts`.
 */
import { NextResponse } from "next/server";
import { edgeHeadersFor, NO_STORE } from "./edge-cache";

export const API_VERSION = "1";

export type SemanticErrorCode =
  | "resource_not_found"
  | "source_unavailable"
  | "missing_param"
  | "bad_param"
  | "unknown_list"
  | "bad_period"
  | "bad_tool_id"
  | "bad_snapshot_id"
  | "bad_cursor"
  | "bad_change_id"
  | "same_snapshot"
  | "list_mismatch"
  | "snapshot_not_found"
  | "no_current_snapshot"
  | "entry_not_found"
  | "tool_not_found"
  | "tool_absent_both"
  | "evidence_inconsistent"
  | "db_unavailable"
  | "internal_error";

export class SemanticError extends Error {
  constructor(
    readonly code: SemanticErrorCode,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "SemanticError";
  }
}

export function jsonResponse(body: Record<string, unknown>, status = 200): NextResponse {
  // #573: only a success can carry a wrapped route's edge headers; an error never does.
  const headers = status >= 200 && status < 300 ? edgeHeadersFor(body) : NO_STORE;
  return NextResponse.json({ apiVersion: API_VERSION, ...body }, { status, headers });
}

export function errorResponse(error: SemanticError): NextResponse {
  return NextResponse.json(
    {
      apiVersion: API_VERSION,
      error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
    },
    { status: error.status, headers: NO_STORE }
  );
}

export const snapshotNotFound = (id: string) =>
  new SemanticError("snapshot_not_found", 404, `no published per-list snapshot has id ${id}`, {
    id,
    // R1: a republish replaces the row and its id; no supersession is recorded in v1.
    supersedes: null,
    note: "A republish of a period replaces its snapshot id; read the list's current snapshot again.",
  });
