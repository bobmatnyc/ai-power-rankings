/**
 * The date an article is sorted and windowed by.
 *
 * Why: #590 — a manual ingest of a page that states no date stores a null `published_date`.
 * Postgres sorts NULLs first under DESC, and a range predicate on the bare column drops them.
 * What: `COALESCE(published_date, created_at)`, the fallback `NewsRepository` already maps rows
 * with; `created_at` is NOT NULL, so the expression never is. For a dated row it is `published_date`.
 * Test: `tests/unit/undated-article-readers-590.test.ts`.
 */

import { and, desc, type SQL, sql } from "drizzle-orm";
import { articles } from "./article-schema";

export const articleEffectiveDate = sql`coalesce(${articles.publishedDate}, ${articles.createdAt})`;

/** ORDER BY term, newest first. */
export const newestArticleFirst: SQL = desc(articleEffectiveDate);

/** The effective date is at or after `start`. */
export function articleDatedSince(start: Date): SQL {
  return sql`${articleEffectiveDate} >= ${sql.param(start, articles.publishedDate)}`;
}

/** The effective date is within `start`..`end`, both inclusive. */
export function articleDatedWithin(start: Date, end: Date): SQL | undefined {
  return and(articleDatedSince(start), sql`${articleEffectiveDate} <= ${sql.param(end, articles.publishedDate)}`);
}
