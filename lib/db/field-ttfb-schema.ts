/**
 * Field TTFB beacon table (#499).
 *
 * Why: the free substitute for Speed Insights field TTFB needs one row per real page
 *   view, with the dimensions #499 asks about (route, country, edge region, cache status)
 *   and no personal data. Kept out of schema.ts, which is over the file-size cap.
 * What: one row per accepted beacon from `app/api/public/field-ttfb/route.ts`.
 *   `country` is `x-vercel-ip-country`; `edge_region` is the first segment of
 *   `x-vercel-id`; `cache_status` is `miss` (rendered for this request), `cached`
 *   (HIT, STALE or PRERENDER) or `unknown`. There is no IP, user id, cookie, user agent,
 *   query string or referrer column. Rows are prunable after 90 days
 *   (docs/performance/field-ttfb-beacon-499.md).
 * Test: `tests/unit/field-ttfb-route-499.test.ts` (matches migration 0034).
 */

import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const fieldTtfbBeacons = pgTable(
  "field_ttfb_beacons",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    route: text("route").notNull(),
    ttfbMs: integer("ttfb_ms").notNull(),
    cacheStatus: text("cache_status").notNull(),
    country: text("country"),
    edgeRegion: text("edge_region"),
  },
  (table) => ({
    routeCreatedAtIdx: index("field_ttfb_beacons_route_created_at_idx").on(table.route, table.createdAt),
    ttfbCheck: check("field_ttfb_beacons_ttfb_ms_check", sql`ttfb_ms BETWEEN 0 AND 60000`),
    routeCheck: check("field_ttfb_beacons_route_check", sql`char_length(route) BETWEEN 1 AND 200`),
    cacheStatusCheck: check(
      "field_ttfb_beacons_cache_status_check",
      sql`cache_status IN ('miss', 'cached', 'unknown')`
    ),
  })
);

export type FieldTtfbBeacon = typeof fieldTtfbBeacons.$inferSelect;
export type NewFieldTtfbBeacon = typeof fieldTtfbBeacons.$inferInsert;
