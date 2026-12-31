/**
 * Field TTFB beacon, server side (#499): geo, cache status, write guard and row shape.
 *
 * Why: the endpoint is a public write. Country and region must come from headers Vercel
 *   sets, never from the client; the row must hold no personal data; and a flood must
 *   not pile up rows.
 * What:
 *   - `geoFromHeaders`: `x-vercel-ip-country` (two letters) and the edge region, the
 *     first segment of `x-vercel-id` (`fra1::iad1::<id>`). The beacon reaches the same
 *     edge region that served the page moments earlier, so it names the regional cache
 *     #499 asks about. A missing or malformed header gives null.
 *   - `classifyCacheStatus`: the browser cannot read `x-vercel-cache` for its own
 *     document, so the page carries its server render time (`renderedAt`) and the beacon
 *     carries the client's monotonic ms since navigation start (`sinceNavMs`). Navigation
 *     start in server time is `receivedAt - sinceNavMs`, so no client wall clock is used.
 *     A render at or after navigation start (less `CACHE_RENDER_TOLERANCE_MS` for beacon
 *     transit) is `miss`; an older render is `cached` (HIT, STALE or PRERENDER); a
 *     render after the beacon arrived, or no timing pair, is `unknown`.
 *   - `fieldTtfbWriteGuard`: at most `FIELD_TTFB_WRITES_PER_WINDOW` writes per minute per
 *     server instance, fixed window, in memory. No network call, so it costs nothing.
 *   - `buildBeaconRow`: exactly route, ttfbMs, cacheStatus, country, edgeRegion.
 * Test: `tests/unit/field-ttfb-route-499.test.ts`.
 */

import type { NewFieldTtfbBeacon } from "@/lib/db/field-ttfb-schema";
import type { FieldTtfbPayload } from "./payload";

export const CACHE_RENDER_TOLERANCE_MS = 5_000;
export const FIELD_TTFB_WRITES_PER_WINDOW = 30;
export const FIELD_TTFB_WINDOW_MS = 60_000;

export type CacheStatus = "miss" | "cached" | "unknown";

const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const REGION_PATTERN = /^[a-z]{3}\d$/;

export function geoFromHeaders(headers: Headers): { country: string | null; edgeRegion: string | null } {
  const country = headers.get("x-vercel-ip-country")?.trim().toUpperCase() ?? "";
  const region = headers.get("x-vercel-id")?.split("::")[0]?.trim() ?? "";
  return {
    country: COUNTRY_PATTERN.test(country) ? country : null,
    edgeRegion: REGION_PATTERN.test(region) ? region : null,
  };
}

export function classifyCacheStatus(payload: FieldTtfbPayload, receivedAtMs: number): CacheStatus {
  const { renderedAt, sinceNavMs } = payload;
  if (renderedAt === undefined || sinceNavMs === undefined) return "unknown";
  if (renderedAt > receivedAtMs + CACHE_RENDER_TOLERANCE_MS) return "unknown";
  const navStart = receivedAtMs - sinceNavMs;
  return renderedAt >= navStart - CACHE_RENDER_TOLERANCE_MS ? "miss" : "cached";
}

/** A fixed-window counter: `tryAcquire` is false once `limit` writes ran in the window. */
export function createWriteGuard(limit: number, windowMs: number, now: () => number = Date.now) {
  let windowStart = Number.NEGATIVE_INFINITY;
  let count = 0;
  return {
    tryAcquire(): boolean {
      const t = now();
      if (t - windowStart >= windowMs) {
        windowStart = t;
        count = 0;
      }
      if (count >= limit) return false;
      count += 1;
      return true;
    },
    reset(): void {
      windowStart = Number.NEGATIVE_INFINITY;
      count = 0;
    },
  };
}

export const fieldTtfbWriteGuard = createWriteGuard(FIELD_TTFB_WRITES_PER_WINDOW, FIELD_TTFB_WINDOW_MS);

/** The insert row. Reads only the two geo headers; nothing else from the request. */
export function buildBeaconRow(
  payload: FieldTtfbPayload,
  headers: Headers,
  receivedAtMs: number
): Pick<NewFieldTtfbBeacon, "route" | "ttfbMs" | "cacheStatus" | "country" | "edgeRegion"> {
  const { country, edgeRegion } = geoFromHeaders(headers);
  return {
    route: payload.route,
    ttfbMs: payload.ttfbMs,
    cacheStatus: classifyCacheStatus(payload, receivedAtMs),
    country,
    edgeRegion,
  };
}

/**
 * The body as text, or null when it exceeds `maxBytes` (declared or actual). Stops reading
 * at the cap. Throws on invalid UTF-8.
 */
export async function readCappedBody(request: Request, maxBytes: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
