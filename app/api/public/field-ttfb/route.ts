/**
 * POST /api/public/field-ttfb — the field TTFB beacon endpoint (#499).
 *
 * Why: free substitute for Speed Insights field TTFB. Public and unauthenticated, so
 *   every bad request ends in a 4xx with no write, and no request ends in a 500.
 * What: reads at most `MAX_BODY_BYTES` (413 over it), validates the payload (400),
 *   answers 204 without a write outside Production (`VERCEL_ENV !== "production"`),
 *   takes a slot from the per-instance write guard (429 when spent), and inserts one
 *   `field_ttfb_beacons` row built from the payload plus the country and edge-region
 *   headers. 204 on a write; 503 when the database is unavailable. POST is the only
 *   export, so Next answers 405 to any other method.
 * Test: `tests/unit/field-ttfb-route-499.test.ts`.
 */

import { getDb } from "@/lib/db/connection";
import { fieldTtfbBeacons } from "@/lib/db/field-ttfb-schema";
import { MAX_BODY_BYTES, parseBeaconPayload } from "@/lib/field-ttfb/payload";
import { buildBeaconRow, fieldTtfbWriteGuard, readCappedBody } from "@/lib/field-ttfb/server";
import { loggers } from "@/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function reply(status: number, error?: string): Response {
  const headers = { "Cache-Control": "no-store" };
  return error ? Response.json({ error }, { status, headers }) : new Response(null, { status, headers });
}

export async function POST(request: Request): Promise<Response> {
  let text: string | null;
  try {
    text = await readCappedBody(request, MAX_BODY_BYTES);
  } catch {
    return reply(400, "invalid_body");
  }
  if (text === null) return reply(413, "too_large");

  const parsed = parseBeaconPayload(text);
  if (!parsed.ok) return reply(parsed.error === "too_large" ? 413 : 400, parsed.error);

  // #499: only real visitors on Production count; preview and local traffic is dropped
  // before the write guard, so it never spends a slot.
  if (process.env.VERCEL_ENV !== "production") return reply(204);

  if (!fieldTtfbWriteGuard.tryAcquire()) return reply(429, "rate_limited");

  const row = buildBeaconRow(parsed.payload, request.headers, Date.now());
  try {
    const db = getDb();
    if (!db) return reply(503, "unavailable");
    await db.insert(fieldTtfbBeacons).values(row);
  } catch (error) {
    loggers.api.error("[field-ttfb] beacon row not written", {
      error: error instanceof Error ? error.message : String(error),
    });
    return reply(503, "unavailable");
  }
  return reply(204);
}
