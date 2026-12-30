/**
 * Paging cursors and change ids of the semantic API (ai-T25).
 *
 * Why: a page must come from the same snapshot and query as the page before it, or a
 *   caller silently stitches two different boards together. A comparison must be
 *   addressable later without a table.
 * What: `encodeCursor(scope, query, offset)` is `base64url(JSON{v:1,s,q,o})`, where `s` is
 *   the snapshot id (or another collection scope) and `q` the first 16 hex chars of the
 *   sha256 of the normalised query (every parameter but `cursor`, sorted). `decodeCursor()`
 *   returns the offset, or throws 400 `bad_cursor` when the token is malformed or was minted
 *   for another scope or query. `encodeChangeId()` is `c1.` + base64url(`list|toolId|from|to`);
 *   `decodeChangeId()` throws 400 `bad_change_id` for anything else.
 * Test: `tests/unit/semantic-core-t25.test.ts`.
 */
import { createHash } from "node:crypto";
import { SemanticError } from "@/lib/semantic/errors";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const unb64 = (token: string) => Buffer.from(token, "base64url").toString("utf8");

/** PURE: the query hash a cursor is bound to; `cursor` itself is excluded. */
export function queryHash(query: Readonly<Record<string, string | undefined>>): string {
  const normal = Object.entries(query)
    .filter(([key, value]) => key !== "cursor" && value !== undefined && value !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  return createHash("sha256").update(normal).digest("hex").slice(0, 16);
}

export function encodeCursor(scope: string, query: Readonly<Record<string, string | undefined>>, offset: number): string {
  return b64(JSON.stringify({ v: 1, s: scope, q: queryHash(query), o: offset }));
}

/** The offset a cursor carries. Throws 400 `bad_cursor` unless it was minted for this scope and query. */
export function decodeCursor(cursor: string, scope: string, query: Readonly<Record<string, string | undefined>>): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(unb64(cursor));
  } catch {
    throw new SemanticError("bad_cursor", 400, "cursor is not a token this API issued");
  }
  const c = parsed as { v?: unknown; s?: unknown; q?: unknown; o?: unknown };
  if (c?.v !== 1 || typeof c.s !== "string" || typeof c.q !== "string" || !Number.isInteger(c.o) || (c.o as number) < 0) {
    throw new SemanticError("bad_cursor", 400, "cursor is not a token this API issued");
  }
  if (c.s !== scope) {
    throw new SemanticError("bad_cursor", 400, "cursor was issued for another snapshot or collection", { expected: scope });
  }
  if (c.q !== queryHash(query)) {
    throw new SemanticError("bad_cursor", 400, "cursor was issued for another query; repeat the original parameters");
  }
  return c.o as number;
}

export interface ChangeKey {
  list: string;
  toolId: string;
  from: string;
  to: string;
}

export function encodeChangeId(key: ChangeKey): string {
  return `c1.${b64([key.list, key.toolId, key.from, key.to].join("|"))}`;
}

export function decodeChangeId(changeId: string): ChangeKey {
  const bad = () => new SemanticError("bad_change_id", 400, "changeId is not an id compare_rank issued");
  if (!changeId.startsWith("c1.")) throw bad();
  const parts = unb64(changeId.slice(3)).split("|");
  if (parts.length !== 4 || parts.some((p) => p === "")) throw bad();
  const [list, toolId, from, to] = parts as [string, string, string, string];
  return { list, toolId, from, to };
}

/**
 * PURE: one page of `items` from the offset `cursor` carries (or 0), bound to `scope` and
 * `query`; `nextCursor` is null on the last page.
 */
export function pageOf<T>(
  items: readonly T[],
  scope: string,
  query: Readonly<Record<string, string | undefined>>,
  limit: number
): { items: T[]; nextCursor: string | null } {
  const cursor = query["cursor"];
  const offset = cursor ? decodeCursor(cursor, scope, query) : 0;
  const end = offset + limit;
  return { items: items.slice(offset, end), nextCursor: end < items.length ? encodeCursor(scope, query, end) : null };
}
