-- Migration: Create the field TTFB beacon table
-- Created: 2026-12-02
-- Description: #499 — one row per page-view beacon posted to /api/public/field-ttfb,
--   the free substitute for Speed Insights field TTFB. Holds the document path,
--   navigation TTFB in ms, a cache status (miss, cached, unknown), and the country and
--   Vercel edge region read from request headers. No IP, user id, cookie, user agent,
--   query string or referrer is stored. Rows older than 90 days are prunable; no job
--   prunes them yet. No existing table is changed.
--   Numbered 0034 because 0033 is the latest on main.
--   Every statement is guarded with IF NOT EXISTS, so a re-run is a no-op.
--   Apply with .github/workflows/apply-migration.yml, migration_file
--   0034_create_field_ttfb_beacons.sql, show_columns_table field_ttfb_beacons.

CREATE TABLE IF NOT EXISTS "field_ttfb_beacons" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "route" text NOT NULL,
  "ttfb_ms" integer NOT NULL,
  "cache_status" text NOT NULL,
  "country" text,
  "edge_region" text,
  CONSTRAINT "field_ttfb_beacons_ttfb_ms_check" CHECK ("ttfb_ms" BETWEEN 0 AND 60000),
  CONSTRAINT "field_ttfb_beacons_route_check" CHECK (char_length("route") BETWEEN 1 AND 200),
  CONSTRAINT "field_ttfb_beacons_cache_status_check" CHECK ("cache_status" IN ('miss', 'cached', 'unknown'))
);
--> statement-breakpoint

-- The p75 read filters by route and a time window (docs/performance/field-ttfb-beacon-499.md).
CREATE INDEX IF NOT EXISTS "field_ttfb_beacons_route_created_at_idx"
ON "field_ttfb_beacons" ("route", "created_at");
--> statement-breakpoint
