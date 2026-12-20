/**
 * Edge-cache headers of the semantic reads that wrap a conventional route (#573).
 *
 * Why: PR 572 moved browser reads to `/api/semantic/v1/*`, which sent `no-store` on every
 *   response, so each visitor reached a function. A wrapped read must be cached exactly as
 *   the route it wraps, and read that policy from the wrapped response itself so the two
 *   cannot drift. Snapshot and ranking operations, and every error, stay `no-store`.
 * What: `carryEdgeHeaders(body, response)` records the wrapped response's edge headers
 *   against the parsed body object (a WeakMap, so concurrent requests cannot mix).
 *   `edgeHeadersFor(body)` returns them for `jsonResponse`, or `no-store` when the body
 *   carries none or the wrapped route sent no `Cache-Control`.
 * Test: `tests/unit/semantic-edge-cache-573.test.ts`.
 */

/** Headers a CDN reads to decide whether and how long to keep a response. */
const EDGE_HEADERS = ["Cache-Control", "CDN-Cache-Control", "Vercel-CDN-Cache-Control", "Vary"] as const;

export const NO_STORE = { "Cache-Control": "no-store" } as const;

const carried = new WeakMap<object, Record<string, string>>();

/** Call only for a successful wrapped response; an error never reaches a body. */
export function carryEdgeHeaders(body: object, response: Response): void {
  const headers: Record<string, string> = {};
  for (const name of EDGE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  // A wrapped route that names no Cache-Control is not edge-cached; say so explicitly.
  if (!headers["Cache-Control"]) return;
  carried.set(body, headers);
}

export function edgeHeadersFor(body: object): Record<string, string> {
  return carried.get(body) ?? NO_STORE;
}
