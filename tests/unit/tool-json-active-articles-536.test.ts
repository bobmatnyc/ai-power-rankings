/**
 * #536: `GET /api/tools/[slug]/json` returns active articles only.
 *
 * Why: the route's metric-history query had no status predicate, and its news
 *   query (`NewsRepository.searchByToolName`) put `status = 'active'` beside an
 *   unparenthesised OR, so an archived article reached both `metricHistory` and
 *   `newsItems`. Rows archived on 12-08 and 12-09 still showed on tool pages.
 * What: runs the route's GET on PGlite (only `getDb` is replaced) for a tool with
 *   one active and one archived article. Both mention the tool with metrics and
 *   carry its name in the title, so each query path would admit the archived row.
 * Test: `npx vitest run tests/unit/tool-json-active-articles-536.test.ts`. No server, no network.
 */

import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkedDb } from "./fixtures/tool-links-183-fixture";

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../../lib/db/connection", () => ({ getDb: () => holder.db }));

import { GET } from "../../app/api/tools/[slug]/json/route";

vi.setConfig({ testTimeout: 60_000 });

// `articles` as lib/db/article-schema.ts declares it, without the ingestion-run FK.
const ARTICLES_DDL = `CREATE TABLE public."articles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "slug" varchar(255) NOT NULL UNIQUE,
  "title" varchar(500) NOT NULL,
  "summary" text,
  "content" text NOT NULL,
  "ingestion_type" varchar(20) NOT NULL,
  "source_url" varchar(1000),
  "source_name" varchar(255),
  "file_name" varchar(255),
  "file_type" varchar(50),
  "tags" text[] DEFAULT '{}'::text[],
  "category" varchar(100),
  "importance_score" integer DEFAULT 5,
  "sentiment_score" numeric(3,2),
  "tool_mentions" jsonb DEFAULT '[]',
  "company_mentions" jsonb DEFAULT '[]',
  "rankings_snapshot" jsonb,
  "author" varchar(255),
  "published_date" timestamptz,
  "ingested_at" timestamptz DEFAULT now(),
  "ingested_by" varchar(255) DEFAULT 'admin',
  "status" varchar(20) DEFAULT 'active',
  "is_processed" boolean DEFAULT false,
  "processed_at" timestamptz,
  "ingestion_run_id" uuid,
  "is_auto_ingested" boolean DEFAULT false,
  "discovery_source" varchar(50) DEFAULT 'manual',
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
)`;

const MENTIONS = JSON.stringify([{ tool: "Cursor", metrics: { swe_bench: { value: 50 } } }]);

let pg: PGlite;
beforeEach(async () => {
  let db: unknown;
  ({ pg, db } = await linkedDb([{ slug: "cursor", name: "Cursor", kind: "harness" }]));
  await pg.exec(ARTICLES_DDL);
  // The archived row is the newer one, so ordering alone never drops it.
  for (const [slug, title, source, status, published] of [
    ["cursor-active", "Cursor ships agents", "Active Source", "active", "2026-12-01T00:00:00Z"],
    ["cursor-archived", "Cursor archived duplicate", "Archived Source", "archived", "2026-12-08T00:00:00Z"],
  ]) {
    await pg.query(
      `INSERT INTO public."articles" (slug, title, content, ingestion_type, source_name, source_url, published_date, tool_mentions, status)
       VALUES ($1, $2, 'Body', 'url', $3, $4, $5, $6::jsonb, $7)`,
      [slug, title, source, `https://example.com/${slug}`, published, MENTIONS, status]
    );
  }
  holder.db = db;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await pg.close();
});

async function get() {
  const res = await GET({ nextUrl: new URL("https://example.test/api/tools/cursor/json") } as never, {
    params: Promise.resolve({ slug: "cursor" }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("#536 GET /api/tools/[slug]/json excludes non-active articles", () => {
  it("an archived article linked to the tool is excluded and an active one is included", async () => {
    const { status, body } = await get();
    expect(status).toBe(200);
    const history = body["metricHistory"] as { source_name: string }[];
    expect(history.map((h) => h.source_name)).toEqual(["Active Source"]);
    const news = body["newsItems"] as { title: string }[];
    expect(news.map((n) => n.title)).toEqual(["Cursor ships agents"]);
  });
});
