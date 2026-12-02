/**
 * Field TTFB beacon payload: the one contract between the browser and the endpoint (#499).
 *
 * Why: Speed Insights field data needs a paid plan (owner ruling on #499: "Build the free
 *   beacon"). The endpoint is a public write, so the payload is validated strictly and
 *   can carry nothing but a path and timings.
 * What: `parseBeaconPayload` takes the raw body text and returns the payload or an error
 *   code. It rejects a body over `MAX_BODY_BYTES`, non-object JSON, unknown keys, a route
 *   that is not a plain path (no query, fragment or space; at most `MAX_ROUTE_LENGTH`), a
 *   TTFB outside 0..60000 integer ms, and a half-present render timing pair.
 * Test: `tests/unit/field-ttfb-beacon-499.test.ts`.
 */

/** Same-origin path under /api/public, which the middleware serves without an auth lookup. */
export const FIELD_TTFB_ENDPOINT = "/api/public/field-ttfb";
export const MAX_BODY_BYTES = 512;
export const MAX_ROUTE_LENGTH = 200;
export const MAX_TTFB_MS = 60_000;
/** A beacon sent later than a day after navigation is not this page view. */
export const MAX_SINCE_NAV_MS = 86_400_000;
// renderedAt is a server epoch ms embedded in the page; anything outside 2020..2100 is not one.
const MIN_RENDERED_AT = Date.UTC(2020, 0, 1);
const MAX_RENDERED_AT = Date.UTC(2100, 0, 1);

/** Path characters only: unreserved, sub-path slashes and percent escapes. */
const ROUTE_PATTERN = /^\/[A-Za-z0-9\-._~/%]*$/;
const ALLOWED_KEYS = new Set(["route", "ttfbMs", "renderedAt", "sinceNavMs"]);

export interface FieldTtfbPayload {
  /** Document path, no query string or fragment. */
  route: string;
  /** Navigation TTFB in whole ms. */
  ttfbMs: number;
  /** Server epoch ms when the document was rendered (from the HTML). Sent with `sinceNavMs`. */
  renderedAt?: number;
  /** Client monotonic ms from navigation start to the send. Sent with `renderedAt`. */
  sinceNavMs?: number;
}

export type ParseError = "too_large" | "invalid_json" | "unknown_field" | "invalid_field";
export type ParseResult = { ok: true; payload: FieldTtfbPayload } | { ok: false; error: ParseError };

function intInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** True for a plain document path the endpoint may store. */
export function isStorableRoute(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ROUTE_LENGTH && ROUTE_PATTERN.test(value);
}

/** Validates a raw beacon body. Never throws. */
export function parseBeaconPayload(text: string): ParseResult {
  // Length in UTF-16 units never exceeds UTF-8 bytes, so this is a lower bound; the
  // route reads the body with a byte cap first.
  if (text.length > MAX_BODY_BYTES) return { ok: false, error: "too_large" };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { ok: false, error: "invalid_json" };
  const record = data as Record<string, unknown>;
  if (Object.keys(record).some((key) => !ALLOWED_KEYS.has(key))) return { ok: false, error: "unknown_field" };

  const { route, ttfbMs, renderedAt, sinceNavMs } = record;
  if (!isStorableRoute(route) || !intInRange(ttfbMs, 0, MAX_TTFB_MS)) return { ok: false, error: "invalid_field" };
  if (renderedAt === undefined && sinceNavMs === undefined) return { ok: true, payload: { route, ttfbMs } };
  if (!intInRange(renderedAt, MIN_RENDERED_AT, MAX_RENDERED_AT) || !intInRange(sinceNavMs, 0, MAX_SINCE_NAV_MS)) {
    return { ok: false, error: "invalid_field" };
  }
  return { ok: true, payload: { route, ttfbMs, renderedAt, sinceNavMs } };
}
