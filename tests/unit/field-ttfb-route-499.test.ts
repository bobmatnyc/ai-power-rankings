/**
 * #499: the field TTFB endpoint writes one row per good beacon, with no personal data.
 *
 * Why: `/api/public/field-ttfb` is a public, unauthenticated write. Bad input must get a
 *   4xx and no row, a flood must stop at a bounded rate, and a row must never hold an IP,
 *   a cookie, a user agent, a referrer or a query string.
 * What: the real `POST` handler runs against PGlite holding the `field_ttfb_beacons`
 *   table created by migration 0034 (`getDb` returns the PGlite drizzle instance). Covers
 *   the stored column set, header-derived country and edge region (missing and malformed
 *   headers store null), cache-status classification, 4xx without a write, the body cap,
 *   the per-instance write guard, 503 when the database is unavailable, and the
 *   migration's shape against the drizzle table. It also runs the p75 query from
 *   docs/performance/field-ttfb-beacon-499.md on seeded rows.
 * Test: `npx vitest run tests/unit/field-ttfb-route-499.test.ts`. No server, no network.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { freshPGlite } from "./fixtures/pglite-template";

const holder = vi.hoisted(() => ({ db: null as unknown, throwOnGetDb: false }));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => {
    if (holder.throwOnGetDb) throw new Error("Database connection not configured");
    return holder.db;
  },
}));

import * as route from "../../app/api/public/field-ttfb/route";
import { fieldTtfbBeacons } from "../../lib/db/field-ttfb-schema";
import {
  CACHE_RENDER_TOLERANCE_MS,
  FIELD_TTFB_WRITES_PER_WINDOW,
  buildBeaconRow,
  classifyCacheStatus,
  fieldTtfbWriteGuard,
  geoFromHeaders,
} from "../../lib/field-ttfb/server";
import { splitStatements } from "../../scripts/apply-migrations";

vi.setConfig({ testTimeout: 60_000 });

const FILE = "0034_create_field_ttfb_beacons.sql";
const SQL_TEXT = readFileSync(path.resolve(__dirname, "../../lib/db/migrations", FILE), "utf8");
const STATEMENTS = splitStatements(SQL_TEXT);
const DOC = readFileSync(path.resolve(__dirname, "../../docs/performance/field-ttfb-beacon-499.md"), "utf8");

const ALLOWED_COLUMNS = ["cache_status", "country", "created_at", "edge_region", "id", "route", "ttfb_ms"];

/** Headers a real browser request carries; none of these values may reach a row. */
const PII_HEADERS = {
  cookie: "__session=secret-cookie-value",
  "user-agent": "Mozilla/5.0 UniqueAgentString/9.9",
  "x-forwarded-for": "203.0.113.77",
  "x-real-ip": "203.0.113.78",
  referer: "https://aipowerranking.com/en?email=person@example.com",
};

const GEO_HEADERS = {
  "x-vercel-ip-country": "DE",
  "x-vercel-id": "fra1::iad1::abcde-1790000000000-0123456789ab",
};

let pg: PGlite;

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await pg.query<Record<string, unknown>>(`SELECT * FROM "field_ttfb_beacons" ORDER BY "created_at"`)).rows;
}

function post(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://aipowerranking.com/api/public/field-ttfb", {
    method: "POST",
    headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
    body,
  });
}

const GOOD = JSON.stringify({ route: "/en", ttfbMs: 3360 });

beforeEach(async () => {
  pg = await freshPGlite();
  for (const statement of STATEMENTS) await pg.exec(statement);
  holder.db = drizzle(pg);
  holder.throwOnGetDb = false;
  fieldTtfbWriteGuard.reset();
  vi.stubEnv("VERCEL_ENV", "production");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await pg.close();
});

describe("#499 only Production writes", () => {
  it("writes on Production", async () => {
    expect((await route.POST(post(GOOD))).status).toBe(204);
    expect(await rows()).toHaveLength(1);
  });

  it.each([["preview"], ["development"], [undefined]])(
    "answers 204 without a write or a guard slot when VERCEL_ENV is %s",
    async (env) => {
      vi.stubEnv("VERCEL_ENV", env);
      for (let i = 0; i <= FIELD_TTFB_WRITES_PER_WINDOW; i++) {
        expect((await route.POST(post(GOOD))).status).toBe(204);
      }
      expect(await rows()).toHaveLength(0);
      // No slot was spent: Production still gets the full window.
      vi.stubEnv("VERCEL_ENV", "production");
      for (let i = 0; i < FIELD_TTFB_WRITES_PER_WINDOW; i++) {
        expect((await route.POST(post(GOOD))).status).toBe(204);
      }
      expect(await rows()).toHaveLength(FIELD_TTFB_WRITES_PER_WINDOW);
    }
  );
});

describe("#499 POST /api/public/field-ttfb", () => {
  it("writes one row per good beacon and answers 204", async () => {
    const response = await route.POST(post(GOOD, { ...GEO_HEADERS }));
    expect(response.status).toBe(204);
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      route: "/en",
      ttfb_ms: 3360,
      cache_status: "unknown",
      country: "DE",
      edge_region: "fra1",
    });
  });

  it("stores only the allowed columns, and no header value a browser sends", async () => {
    const response = await route.POST(post(GOOD, { ...PII_HEADERS, ...GEO_HEADERS }));
    expect(response.status).toBe(204);
    const [row] = await rows();
    expect(Object.keys(row as object).sort()).toEqual(ALLOWED_COLUMNS);
    const stored = JSON.stringify(row);
    for (const value of Object.values(PII_HEADERS)) expect(stored).not.toContain(value);
    expect(stored).not.toContain("203.0.113");
    expect(stored).not.toContain("example.com");
  });

  it("the table and the insert row carry only the allowed columns", () => {
    expect(getTableConfig(fieldTtfbBeacons).columns.map((c) => c.name).sort()).toEqual(ALLOWED_COLUMNS);
    const row = buildBeaconRow(
      { route: "/en", ttfbMs: 1, renderedAt: 1_790_000_000_000, sinceNavMs: 10 },
      new Headers({ ...PII_HEADERS, ...GEO_HEADERS }),
      1_790_000_000_500
    );
    expect(Object.keys(row).sort()).toEqual(["cacheStatus", "country", "edgeRegion", "route", "ttfbMs"]);
  });

  it.each([
    ["bad JSON", "{", 400],
    ["an unknown field", JSON.stringify({ route: "/en", ttfbMs: 1, userAgent: "x" }), 400],
    ["a query string in the route", JSON.stringify({ route: "/en?q=1", ttfbMs: 1 }), 400],
    ["a TTFB over 60000", JSON.stringify({ route: "/en", ttfbMs: 60_001 }), 400],
    ["an empty body", "", 400],
    ["an oversize body", JSON.stringify({ route: "/en", ttfbMs: 1, pad: "x".repeat(10_000) }), 413],
  ])("answers 4xx and writes nothing for %s", async (_label, body, status) => {
    const response = await route.POST(post(body));
    expect(response.status).toBe(status);
    expect(await rows()).toHaveLength(0);
  });

  it("refuses a declared content-length over the cap before reading the body", async () => {
    const request = post(GOOD, { "content-length": "100000" });
    const response = await route.POST(request);
    expect(response.status).toBe(413);
    expect(await rows()).toHaveLength(0);
  });

  it("exports POST only, so other methods get 405 from Next", () => {
    const handlers = Object.keys(route).filter((k) => /^(GET|HEAD|PUT|PATCH|DELETE|OPTIONS)$/.test(k));
    expect(handlers).toEqual([]);
    expect(typeof route.POST).toBe("function");
  });

  it("stops writing at the per-instance limit and answers 429 without a row", async () => {
    for (let i = 0; i < FIELD_TTFB_WRITES_PER_WINDOW; i++) {
      expect((await route.POST(post(GOOD))).status).toBe(204);
    }
    const refused = await route.POST(post(GOOD));
    expect(refused.status).toBe(429);
    expect(await rows()).toHaveLength(FIELD_TTFB_WRITES_PER_WINDOW);
  });

  it("answers 503, not 500, when the database is unavailable", async () => {
    holder.throwOnGetDb = true;
    const response = await route.POST(post(GOOD));
    expect(response.status).toBe(503);
  });
});

describe("#499 header-derived geo", () => {
  it.each([
    ["both headers", GEO_HEADERS, { country: "DE", edgeRegion: "fra1" }],
    ["no headers", {}, { country: null, edgeRegion: null }],
    ["a malformed country", { "x-vercel-ip-country": "<script>" }, { country: null, edgeRegion: null }],
    ["a malformed request id", { "x-vercel-id": "not-a-vercel-id" }, { country: null, edgeRegion: null }],
    ["a lowercase country", { "x-vercel-ip-country": "jp", "x-vercel-id": "hnd1::abc" }, { country: "JP", edgeRegion: "hnd1" }],
  ])("%s", (_label, headers, expected) => {
    expect(geoFromHeaders(new Headers(headers))).toEqual(expected);
  });
});

describe("#499 cache status from server clocks", () => {
  const received = 1_790_000_100_000;

  it("is unknown without the render timing pair", () => {
    expect(classifyCacheStatus({ route: "/en", ttfbMs: 1 }, received)).toBe("unknown");
  });

  it("is miss when the document was rendered after the navigation started", () => {
    const navStart = received - 2_000;
    expect(classifyCacheStatus({ route: "/en", ttfbMs: 1, renderedAt: navStart + 400, sinceNavMs: 2_000 }, received)).toBe(
      "miss"
    );
  });

  it("is cached when the document was rendered well before the navigation", () => {
    const navStart = received - 2_000;
    const renderedAt = navStart - CACHE_RENDER_TOLERANCE_MS - 1;
    expect(classifyCacheStatus({ route: "/en", ttfbMs: 1, renderedAt, sinceNavMs: 2_000 }, received)).toBe("cached");
  });

  it("is unknown when the render time is after the beacon arrived (forged or not this document)", () => {
    const renderedAt = received + CACHE_RENDER_TOLERANCE_MS + 1;
    expect(classifyCacheStatus({ route: "/en", ttfbMs: 1, renderedAt, sinceNavMs: 2_000 }, received)).toBe("unknown");
  });
});

describe("#499 migration 0034", () => {
  it("creates only the new table and its index, every statement IF NOT EXISTS", () => {
    expect(STATEMENTS).toHaveLength(2);
    const code = STATEMENTS.map((s) =>
      s
        .split("\n")
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n")
        .trim()
    );
    expect(code[0]).toMatch(/^CREATE TABLE IF NOT EXISTS "field_ttfb_beacons" \(/);
    expect(code[1]).toMatch(
      /^CREATE INDEX IF NOT EXISTS "field_ttfb_beacons_route_created_at_idx"\s+ON "field_ttfb_beacons" \("route", "created_at"\)/
    );
    expect(code.join("\n")).not.toMatch(/\b(ALTER|DROP|UPDATE|DELETE|INSERT|TRUNCATE)\b/i);
  });

  it("matches the drizzle table's columns, nullability and index", async () => {
    const columns = (
      await pg.query<{ column_name: string; is_nullable: string }>(
        `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'field_ttfb_beacons'`
      )
    ).rows;
    const drizzleColumns = getTableConfig(fieldTtfbBeacons).columns;
    expect(columns.map((c) => c.column_name).sort()).toEqual(drizzleColumns.map((c) => c.name).sort());
    for (const column of drizzleColumns) {
      const db = columns.find((c) => c.column_name === column.name);
      expect(db?.is_nullable, column.name).toBe(column.notNull ? "NO" : "YES");
    }
    expect(getTableConfig(fieldTtfbBeacons).indexes.map((i) => i.config.name)).toEqual([
      "field_ttfb_beacons_route_created_at_idx",
    ]);
  });

  it("re-running the migration is a no-op", async () => {
    for (const statement of STATEMENTS) await pg.exec(statement);
    await route.POST(post(GOOD));
    expect(await rows()).toHaveLength(1);
  });

  it("the database refuses an out-of-range TTFB and an unknown cache status written around the endpoint", async () => {
    await expect(
      pg.query(`INSERT INTO "field_ttfb_beacons" ("route", "ttfb_ms", "cache_status") VALUES ('/en', 60001, 'miss')`)
    ).rejects.toThrow();
    await expect(
      pg.query(`INSERT INTO "field_ttfb_beacons" ("route", "ttfb_ms", "cache_status") VALUES ('/en', 1, 'HIT')`)
    ).rejects.toThrow();
  });
});

describe("#499 p75 query in docs/performance/field-ttfb-beacon-499.md", () => {
  it("computes p75 TTFB per route, country and cache status over the window", async () => {
    const query = /```sql p75\n([\s\S]+?)```/.exec(DOC)?.[1];
    expect(query, "the doc's ```sql p75 block").toBeDefined();
    const values: string[] = [];
    // 40 cached /en rows from DE at 100..4000 ms, 40 miss rows from DE at 3000 ms, and one
    // row outside the 7-day window that must not count.
    for (let i = 1; i <= 40; i++) values.push(`('/en', ${i * 100}, 'cached', 'DE', 'fra1', now() - interval '1 day')`);
    for (let i = 1; i <= 40; i++) values.push(`('/en', 3000, 'miss', 'DE', 'fra1', now() - interval '2 days')`);
    values.push(`('/en', 59000, 'cached', 'DE', 'fra1', now() - interval '30 days')`);
    await pg.exec(
      `INSERT INTO "field_ttfb_beacons" ("route", "ttfb_ms", "cache_status", "country", "edge_region", "created_at") VALUES ${values.join(", ")};`
    );

    const result = await pg.query<{ route: string; country: string; cache_status: string; n: number; p75_ttfb_ms: number }>(
      query as string
    );
    const byStatus = Object.fromEntries(result.rows.map((r) => [r.cache_status, r]));
    expect(Number(byStatus.cached?.n)).toBe(40);
    expect(Number(byStatus.cached?.p75_ttfb_ms)).toBe(3025);
    expect(Number(byStatus.miss?.p75_ttfb_ms)).toBe(3000);
    expect(byStatus.cached).toMatchObject({ route: "/en", country: "DE" });
  });

  it("the p75-prefix variant folds /en/tools/<slug> paths into one /en/tools/* group", async () => {
    const query = /```sql p75-prefix\n([\s\S]+?)```/.exec(DOC)?.[1];
    expect(query, "the doc's ```sql p75-prefix block").toBeDefined();
    const values: string[] = [];
    // 30 tool pages across three slugs; no slug alone reaches n >= 30. Plus 30 /en rows.
    for (let i = 0; i < 30; i++) values.push(`('/en/tools/tool-${i % 3}', ${(i + 1) * 10}, 'cached', 'US')`);
    for (let i = 0; i < 30; i++) values.push(`('/en', 500, 'miss', 'US')`);
    await pg.exec(
      `INSERT INTO "field_ttfb_beacons" ("route", "ttfb_ms", "cache_status", "country") VALUES ${values.join(", ")};`
    );

    const result = await pg.query<{ route_group: string; n: number; p75_ttfb_ms: number }>(query as string);
    expect(result.rows.map((r) => [r.route_group, Number(r.n)])).toEqual([
      ["/en", 30],
      ["/en/tools/*", 30],
    ]);
    // 10..300 step 10: position 0.75 * 29 = 21.75 -> 220 + 0.75 * 10.
    expect(Number(result.rows[1]?.p75_ttfb_ms)).toBe(227.5);
  });
});
