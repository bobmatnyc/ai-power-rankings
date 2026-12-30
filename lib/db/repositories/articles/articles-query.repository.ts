/**
 * Articles Query Repository
 * Handles search and filter operations for articles
 */

import { and, desc, eq, sql as sqlTag } from "drizzle-orm";
import {
  type Article,
  articles,
} from "@/lib/db/article-schema";
import { newestArticleFirst } from "@/lib/db/article-effective-date"; // #590
import { getDb } from "@/lib/db/connection";
import { toolMentionMatches } from "@/lib/db/tool-mention-match"; // #434

type DbInstance = ReturnType<typeof getDb>;

export class ArticlesQueryRepository {
  private db: DbInstance;

  constructor() {
    this.db = getDb();
  }

  private ensureConnection(): void {
    if (!this.db) {
      this.db = getDb();
      if (!this.db) {
        throw new Error("Database connection not available");
      }
    }
  }

  /**
   * Get articles that mention a specific tool by name
   */
  async getArticlesByToolMention(toolName: string): Promise<Article[]> {
    // Use JSONB containment operator
    const result = await this.db
      ?.select()
      .from(articles)
      // #434: string-form rows (old admin saves) match as well as {tool} objects.
      .where(toolMentionMatches(articles.toolMentions, toolName))
      .orderBy(newestArticleFirst);
    return result || [];
  }

  /**
   * Get articles that mention a specific company by name
   */
  async getArticlesByCompanyMention(companyName: string): Promise<Article[]> {
    // Use JSONB containment operator
    const result = await this.db
      ?.select()
      .from(articles)
      .where(sqlTag`${articles.companyMentions} @> ${JSON.stringify([{ company: companyName }])}`)
      .orderBy(newestArticleFirst);
    return result || [];
  }

  /**
   * Get articles by importance score threshold
   */
  async getImportantArticles(minScore = 7): Promise<Article[]> {
    const result = await this.db
      ?.select()
      .from(articles)
      .where(and(eq(articles.status, "active"), sqlTag`${articles.importanceScore} >= ${minScore}`))
      .orderBy(desc(articles.importanceScore), newestArticleFirst);
    return result || [];
  }

  /**
   * Search articles by tags
   */
  async searchArticlesByTags(tags: string[]): Promise<Article[]> {
    // Use array overlap operator
    const result = await this.db
      ?.select()
      .from(articles)
      .where(sqlTag`${articles.tags} && ARRAY[${tags.map((t) => `'${t}'`).join(",")}]::text[]`)
      .orderBy(newestArticleFirst);
    return result || [];
  }

  /**
   * Find articles that mention a specific tool by ID
   */
  async findByToolMention(toolId: string): Promise<Article[]> {
    this.ensureConnection();
    if (!this.db) throw new Error("Database not connected");

    const result = await this.db
      .select()
      .from(articles)
      .where(sqlTag`${articles.toolMentions}::jsonb @> ${JSON.stringify([toolId])}::jsonb`)
      .orderBy(newestArticleFirst);

    return result || [];
  }
}
