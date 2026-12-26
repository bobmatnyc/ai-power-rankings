/**
 * #590: every reader of `published_date` handles a null one.
 *
 * Why: Postgres sorts NULLs first under DESC, so an undated article would sit at the top of
 *   /news, the RSS feed and What's New; a range predicate on the bare column drops it.
 * What: runs the real readers and the real insert on PGlite (only `getDb` is replaced) with a
 *   newer dated row, an undated row created 3 days ago, and an older dated row. Each reader must
 *   return the undated row between the two, by `created_at`.
 * Test: `npx vitest run tests/unit/undated-article-readers-590.test.ts`. No server, no network.
 */

import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { holder, revalidatePath } = vi.hoisted(() => ({
  holder: { db: null as unknown },
  revalidatePath: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", async (original) => ({ ...(await original<object>()), revalidatePath }));
vi.mock("../../lib/db/connection", () => ({ getDb: () => holder.db }));

import { GET as toolJson } from "../../app/api/tools/[slug]/json/route";
import { GET as whatsNew } from "../../app/api/whats-new/route";
import { ArticlesRepository } from "../../lib/db/repositories/articles.repository";
import { NewsRepository } from "../../lib/db/repositories/news";
import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import { createWeeklyDigestRepository } from "../../lib/services/weekly-digest.repository";
import { WhatsNewAggregationService } from "../../lib/services/whats-new-aggregation.service";
import { splitStatements } from "../../scripts/apply-migrations";
import { chainDb, readMigration } from "./fixtures/migration-chain-183";

const DAY_MS = 86_400_000;
// Mid-month, so the three rows are always in one calendar month for the monthly aggregation.
const NOW = new Date("2026-12-20T12:00:00.000Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);
const EXPECTED = ["dated-newer", "undated", "dated-older"];
const MENTIONS = JSON.stringify([{ tool: "Cursor", metrics: { swe_bench: { value: 50 } } }, "tool-1"]);

let pg: PGlite;
beforeAll(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  pg = await chainDb("0017_backfill_tool_kind.sql");
  for (const statement of splitStatements(readMigration("0020_rankings_per_list.sql"))) await pg.exec(statement);
  // The migration that added these columns is not in the repository (see BRIDGE_BEFORE_0012 in the fixture).
  await pg.exec(`ALTER TABLE public."articles" ADD COLUMN IF NOT EXISTS "ingestion_run_id" uuid,
    ADD COLUMN IF NOT EXISTS "is_auto_ingested" boolean DEFAULT false,
    ADD COLUMN IF NOT EXISTS "discovery_source" varchar(50) DEFAULT 'manual'`);
  holder.db = drizzle(pg);
}, 120_000);
afterAll(async () => {
  vi.useRealTimers();
  await pg.close();
});

beforeEach(async () => {
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
  revalidatePath.mockClear();
  await pg.query(`DELETE FROM public."articles"`);
  for (const [slug, published, created] of [
    ["dated-newer", ago(1), ago(1)],
    ["undated", null, ago(3)],
    ["dated-older", ago(5), ago(2)],
  ] as const) {
    await pg.query(
      `INSERT INTO public."articles" (slug, title, content, ingestion_type, source_name, importance_score, tool_mentions, company_mentions, status, published_date, created_at)
       VALUES ($1::text, $1::text || ' Cursor', 'Body', 'url', $1::text, 9, $2::jsonb, '[{"company":"Anysphere"}]'::jsonb, 'active', $3, $4)`,
      [slug, MENTIONS, published?.toISOString() ?? null, created.toISOString()]
    );
  }
});

const slugs = (rows: ReadonlyArray<{ slug: string }>) => rows.map((row) => row.slug);
const titles = (rows: ReadonlyArray<{ title: string }>) => rows.map((row) => row.title.replace(" Cursor", ""));
const news = () => new NewsRepository();
const repo = () => new ArticlesRepository();

const READERS: Array<[string, () => Promise<string[]>]> = [
  ["NewsRepository.getAll", async () => slugs(await news().getAll())],
  ["NewsRepository.getPublishedSlugs (sitemap)", async () => slugs(await news().getPublishedSlugs())],
  ["NewsRepository.getPageFiltered (RSS)", async () => slugs(await news().getPageFiltered({ limit: 10 }))],
  ["NewsRepository.getPaginatedFiltered (/api/news)", async () => slugs((await news().getPaginatedFiltered({ limit: 10 })).articles)],
  ["NewsRepository.getByDateRange", async () => slugs(await news().getByDateRange(ago(6), NOW))],
  ["NewsRepository.getRecent", async () => slugs(await news().getRecent(10))],
  ["NewsRepository.searchByToolName", async () => slugs(await news().searchByToolName("Cursor"))],
  ["ArticlesRepository.getArticles", async () => slugs(await repo().getArticles({ status: "active" }))],
  ["ArticlesRepository.getArticlesByToolMention", async () => slugs(await repo().getArticlesByToolMention("Cursor"))],
  ["ArticlesRepository.getArticlesByCompanyMention", async () => slugs(await repo().getArticlesByCompanyMention("Anysphere"))],
  ["ArticlesRepository.getImportantArticles", async () => slugs(await repo().getImportantArticles(7))],
  ["ArticlesRepository.findByToolMention", async () => slugs(await repo().findByToolMention("tool-1"))],
  ["weekly digest", async () => slugs(await createWeeklyDigestRepository().loadArticles({ start: ago(6), end: NOW }))],
  ["What's New monthly aggregation", async () => titles((await new WhatsNewAggregationService().getMonthlyData(12, 2026)).newsArticles)],
  ["same-event lookback", async () => titles(await new AutomatedIngestionService().getRecentArticleTitles(7))],
  [
    "/api/whats-new",
    async () => {
      const res = await whatsNew({ nextUrl: new URL("https://example.test/api/whats-new?days=7") } as never);
      const { feed } = (await res.json()) as { feed: Array<{ type: string; slug: string }> };
      return slugs(feed.filter((item) => item.type === "news"));
    },
  ],
  [
    "/api/tools/[slug]/json metric history",
    async () => {
      const req = { nextUrl: new URL("https://example.test/api/tools/cursor/json") } as never;
      const res = await toolJson(req, { params: Promise.resolve({ slug: "cursor" }) });
      return ((await res.json()) as { metricHistory: Array<{ source_name: string }> }).metricHistory.map((m) => m.source_name);
    },
  ],
];

describe("an undated article is placed by created_at (#590)", () => {
  it.each(READERS)("%s", async (_name, read) => {
    expect(await read()).toEqual(EXPECTED);
  });

  it("still leaves an undated article created outside the window out of it", async () => {
    await pg.query(`UPDATE public."articles" SET created_at = $1 WHERE slug = 'undated'`, [ago(9).toISOString()]);
    expect(slugs(await createWeeklyDigestRepository().loadArticles({ start: ago(6), end: NOW }))).toEqual(["dated-newer", "dated-older"]);
    expect(titles(await new AutomatedIngestionService().getRecentArticleTitles(7))).toEqual(["dated-newer", "dated-older"]);
  });

  it("gives the digest a null date, which its prompt shows as undated", async () => {
    const rows = await createWeeklyDigestRepository().loadArticles({ start: ago(6), end: NOW });
    expect(rows.find((row) => row.slug === "undated")?.publishedAt).toBeNull();
  });

  it("gives the same-event test created_at for an undated article", async () => {
    const rows = await new AutomatedIngestionService().getRecentArticleTitles(7);
    expect(rows.map((row) => row.publishedDate)).toEqual([ago(1), ago(3), ago(5)]);
  });
});

describe("ArticlesRepository.createArticle (#590)", () => {
  const input = { slug: "new-row", title: "New row", content: "Body", ingestionType: "text" as const };

  it.each([
    ["null", { publishedDate: null }],
    ["no date", {}],
  ])("stores %s as null, not today, and refreshes the news caches", async (_label, date) => {
    const created = await repo().createArticle({ ...input, ...date });
    expect(created.publishedDate).toBeNull();
    expect(revalidatePath).toHaveBeenCalledWith("/api/news", "layout");
  });

  it("stores a known date unchanged", async () => {
    const created = await repo().createArticle({ ...input, publishedDate: ago(30) });
    expect(created.publishedDate).toEqual(ago(30));
  });
});
