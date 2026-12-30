/**
 * Article Database Service
 * Enhanced service that integrates with the database for full article management
 */

import { eq, inArray } from "drizzle-orm";
import { currentListBoardsWhere, listBoardEntries, NoCurrentListBoardsError } from "@/lib/rankings/list-boards";
import type {
  Article,
  ArticleProcessingLog,
  ArticleRankingsChange,
  DryRunResult,
  IngestedArticle,
  NewArticle,
  NewArticleRankingsChange,
} from "@/lib/db/article-schema";
import { getDb } from "@/lib/db/connection";
import { ArticlesRepository } from "@/lib/db/repositories/articles.repository";
import { companies, rankings, tools } from "@/lib/db/schema";
import type {
  CurrentRanking,
  RankingChange,
  RankingsSnapshot,
  ValidatedCompanyMention,
  ValidatedToolMention,
} from "@/lib/types/article-analysis";
import {
  cleanCompanyMentions,
  cleanToolMentions,
  ensureArray,
  validateImportanceScore,
  validateSentimentScore,
} from "@/lib/types/article-analysis";
import { createDeleteRevertStore, revertArticleAndSoftDelete } from "./article-delete-revert";
import type { PageDateSignal } from "./page-published-date"; // #590
import { manualPageDate, pageStatesPublicationDate, textBlocks } from "./publication-byline"; // #595
import {
  previewPublishedDate, // #586
  resolveEffectivePublishedDate,
  type ResolvePublishedDateInput,
} from "./published-date-resolver";
import { INSERT_PAGE_FETCH_MAX_BYTES } from "./public-page-fetch"; // #575
import {
  AIAnalyzer,
  type ArticleIngestionInput,
  ContentExtractor,
  RankingsCalculator,
} from "./article-ingestion.service";

// #180: recalculation never reads the summary, so it must not be rejected or retried.
const RECALCULATE_ANALYSIS_OPTIONS = { validateSummary: false };

export class ArticleDatabaseService {
  private articlesRepo: ArticlesRepository;
  private db: ReturnType<typeof getDb>;
  private contentExtractor: ContentExtractor;
  private aiAnalyzer: AIAnalyzer;
  private rankingsCalculator: RankingsCalculator;

  constructor() {
    this.articlesRepo = new ArticlesRepository();
    this.db = getDb();
    if (!this.db) {
      throw new Error("Database connection not available");
    }
    this.contentExtractor = new ContentExtractor();
    this.aiAnalyzer = new AIAnalyzer();
    this.rankingsCalculator = new RankingsCalculator();
  }

  // Expose the articles repository for direct access
  getArticlesRepo(): ArticlesRepository {
    return this.articlesRepo;
  }

  /**
   * Complete article ingestion with database operations
   */
  async ingestArticle(input: ArticleIngestionInput): Promise<DryRunResult | IngestedArticle> {
    const startTime = Date.now();

    // For dry runs, we don't need to create a processing log with articleId
    // For actual ingestion, we'll create the log after creating the article
    let processingLog: ArticleProcessingLog | null = null;

    try {
      // Step 1: Extract content
      let content: string;
      let sourceUrl: string | undefined;
      let analysis: any; // Keep as any for compatibility with existing RankingsCalculator // Will be assigned based on input type
      // #588: whether the page text states the LLM date.
      let articleDateOnPage: boolean | undefined;
      let pageDate: PageDateSignal = null; // #590

      // Handle preprocessed data (skip extraction and AI analysis)
      if (input.type === "preprocessed") {
        // Use the already-analyzed data
        if (!input.preprocessedData) {
          throw new Error("Preprocessed type requires preprocessedData");
        }
        // The preprocessedData contains the full result including article and predictedChanges
        analysis = input.preprocessedData.article || input.preprocessedData;
        content = analysis.content || analysis.rewritten_excerpt || "";
        sourceUrl = analysis.sourceUrl || analysis.url;
        // #588: content here is the LLM rewrite, so the check ran upstream on the page text.
        articleDateOnPage = typeof analysis.article_date_on_page === "boolean" ? analysis.article_date_on_page : undefined;
        pageDate = analysis.page_published_date ?? null; // #536
      } else {
        // Normal flow for other types
        let blocks: string[] | undefined; // #595
        switch (input.type) {
          case "url":
            sourceUrl = input.input;
            // #575: this branch serves a manual (admin) URL ingest; the automated run reaches the
            // database through ArticleIngestionService with preprocessed data, not here.
            const urlResult = await this.contentExtractor.extractFromUrl(input.input!, {
              maxBytes: INSERT_PAGE_FETCH_MAX_BYTES,
            });
            content = typeof urlResult === 'string' ? urlResult : urlResult.content;
            pageDate = typeof urlResult === 'string' ? null : (urlResult.pageDate ?? null); // #590
            blocks = typeof urlResult === 'string' ? [] : (urlResult.blocks?.() ?? []); // #595: no blocks, no confirmed text date
            break;
          case "file":
            if (!input.mimeType || !input.fileName) {
              throw new Error("File ingestion requires mimeType and fileName");
            }
            content = await this.contentExtractor.extractFromFile(
              input.input!,
              input.mimeType,
              input.fileName
            );
            break;
          case "text":
            content = input.input!;
            break;
        }

        // Step 2: Analyze content with AI (only for non-preprocessed)
        analysis = await this.aiAnalyzer.analyzeContent(content, {
          url: sourceUrl,
          fileName: input.fileName,
          author: input.metadata?.author,
        });
        // #590, #595: a date the content does not state as its publication date is not stored.
        blocks ??= textBlocks(content);
        articleDateOnPage = pageStatesPublicationDate(blocks, analysis.published_date);
        pageDate = manualPageDate(blocks, pageDate);
      }

      // Step 3: Get current state from database
      const allTools = await this.getAllTools(); // Get ALL tools for matching (54+)
      const currentRankings = await this.getCurrentRankings(); // Get ranked tools for rank lookup (5)
      const existingTools = await this.getExistingToolNames();
      const existingCompanies = await this.getExistingCompanyNames();

      // Step 4: Take rankings snapshot (for rollback)
      const rankingsSnapshot = await this.createRankingsSnapshot();

      // Step 5: Calculate predicted changes (or use preprocessed ones)
      let predictedChanges: DryRunResult["predictedChanges"];
      let newTools: DryRunResult["newTools"];
      let newCompanies: DryRunResult["newCompanies"];

      if (input.type === "preprocessed" && input.preprocessedData.predictedChanges) {
        // Use the already-calculated changes and entities
        predictedChanges = input.preprocessedData
          .predictedChanges as DryRunResult["predictedChanges"];
        newTools = (input.preprocessedData.newTools || []) as DryRunResult["newTools"];
        newCompanies = (input.preprocessedData.newCompanies || []) as DryRunResult["newCompanies"];
      } else {
        // Calculate changes using ALL tools for matching, rankings for rank info
        predictedChanges = this.rankingsCalculator.calculateRankingChanges(
          analysis,
          allTools,
          currentRankings
        );

        const entities = this.rankingsCalculator.identifyNewEntities(
          analysis,
          existingTools,
          existingCompanies
        );
        newTools = entities.newTools as DryRunResult["newTools"];
        newCompanies = entities.newCompanies as DryRunResult["newCompanies"];
      }

      // #132: Tavily's self-reported date is almost always truthy, so the
      // previous `metadata.publishedDate || analysis.published_date` made it
      // unconditionally beat the date the LLM read out of the article text —
      // the direct mechanism behind the 2026-09-03 run inserting three
      // same-day articles dated Aug 20, Aug 21 and Aug 30. Resolution now
      // runs here, after extraction and analysis, where both signals exist.
      // #595: the dry-run preview and the insert resolve the same input.
      const dateInput: ResolvePublishedDateInput = {
        articleDate: analysis.published_date,
        articleDateOnPage, // #588: a placeholder LLM date is not a date
        searchDate: input.metadata?.publishedDate,
        // #536: the fetched page's own date; confirms or refutes the search date.
        pageDate,
        discoveredVia: input.metadata?.discoveredVia,
        discoveredAt: input.metadata?.discoveredAt,
        // #132: undefined for a manual ingest, where the resolver falls back
        // to RESOLVER_WINDOW_DAYS.
        windowDays: input.metadata?.windowDays,
      };

      // Step 6: Handle dry run vs complete ingestion
      if (input.dryRun) {
        // For dry runs, we don't create a processing log since there's no article

        // Return dry run result
        const dryRunResult: DryRunResult = {
          article: {
            title: analysis.title,
            summary: analysis.summary,
            content: `${content.substring(0, 1000)}...`,
            ingestionType: input.type,
            sourceUrl,
            sourceName: analysis.source,
            fileName: input.fileName,
            fileType: input.mimeType,
            tags: analysis.tags,
            category: analysis.category,
            importanceScore: analysis.importance_score,
            sentimentScore: analysis.overall_sentiment?.toString() || "0",
            toolMentions: analysis.tool_mentions,
            companyMentions: analysis.company_mentions,
            author: input.metadata?.author,
            publishedDate: previewPublishedDate(dateInput), // #595: the date the insert would store
          },
          predictedChanges,
          newTools,
          newCompanies,
          summary: {
            totalToolsAffected: predictedChanges.length,
            totalNewTools: newTools.length,
            totalNewCompanies: newCompanies.length,
            averageRankChange:
              predictedChanges.reduce((sum, c) => sum + (c.rankChange || 0), 0) /
              (predictedChanges.length || 1),
            averageScoreChange:
              predictedChanges.reduce((sum, c) => sum + (c.scoreChange || 0), 0) /
              (predictedChanges.length || 1),
          },
        };

        return dryRunResult;
      } else {
        // Complete ingestion with database changes

        // Generate unique slug
        const slug = await this.articlesRepo.generateUniqueSlug(analysis.title);

        // Use imported helper functions for type safety

        // Validate and clean tool mentions using type-safe functions
        const cleanedToolMentions: ValidatedToolMention[] = cleanToolMentions(
          analysis.tool_mentions
        );

        // Extract tool IDs from predictedChanges to ensure proper tool count display
        // This maps tool names to their database IDs for accurate tracking
        const toolIdsFromChanges = predictedChanges
          .filter((change) => change.toolId && change.toolName)
          .map((change) => ({
            id: change.toolId,
            name: change.toolName,
          }));

        // Enhance toolMentions with tool IDs from predictedChanges
        // This ensures the tool count displays correctly even if AI analysis
        // doesn't provide complete tool mention data
        const enhancedToolMentions = cleanedToolMentions.map((mention) => {
          const matchingTool = toolIdsFromChanges.find(
            (tool) =>
              tool.name.toLowerCase() === mention.name.toLowerCase() ||
              mention.name.toLowerCase().includes(tool.name.toLowerCase()) ||
              tool.name.toLowerCase().includes(mention.name.toLowerCase())
          );
          return matchingTool ? { ...mention, toolId: matchingTool.id } : mention;
        });

        // Add any tools from predictedChanges that weren't in the AI analysis
        const mentionedToolNames = new Set(
          cleanedToolMentions.map((m) => m.name.toLowerCase())
        );
        const additionalTools = toolIdsFromChanges.filter(
          (tool) => !mentionedToolNames.has(tool.name.toLowerCase())
        );
        const additionalMentions = additionalTools.map((tool) => ({
          name: tool.name,
          relevance: 0.5,
          sentiment: 0,
          context: "Detected from ranking changes",
          toolId: tool.id,
        }));

        const finalToolMentions = [...enhancedToolMentions, ...additionalMentions];

        // Validate and clean company mentions using type-safe functions
        const cleanedCompanyMentions: ValidatedCompanyMention[] = cleanCompanyMentions(
          analysis.company_mentions
        );

        const effectivePublishedDate = resolveEffectivePublishedDate(dateInput); // #132, #595

        // Create article with validated data
        const newArticle: NewArticle = {
          slug,
          title: (analysis.title || "Untitled").substring(0, 500), // Enforce max length
          summary: analysis.summary || "",
          content: content || "",
          // Map preprocessed to 'text' since it's not a valid enum value in the database
          ingestionType: input.type === "preprocessed" ? "text" : input.type,
          sourceUrl: sourceUrl ? sourceUrl.substring(0, 1000) : null, // Enforce max length
          sourceName: analysis.source ? analysis.source.substring(0, 255) : null,
          fileName: input.fileName ? input.fileName.substring(0, 255) : null,
          fileType: input.mimeType ? input.mimeType.substring(0, 50) : null,
          tags: [
            ...ensureArray(analysis.tags).filter(
              (tag: unknown): tag is string => typeof tag === "string"
            ),
          ],
          category: analysis.category ? analysis.category.substring(0, 100) : null,
          importanceScore: validateImportanceScore(analysis.importance_score),
          sentimentScore: validateSentimentScore(analysis.overall_sentiment),
          // Ensure JSON fields are properly formatted
          toolMentions: finalToolMentions,
          companyMentions: cleanedCompanyMentions,
          rankingsSnapshot: rankingsSnapshot || null,
          author: (
            input.metadata?.author ||
            (analysis.source && analysis.source !== "Unknown" ? analysis.source : "APR Team")
          ).substring(0, 255),
          publishedDate: effectivePublishedDate.date, // #132: see the resolver above
          ingestedBy: "admin",
          status: "active",
          isProcessed: false,
          // Automated ingestion metadata
          isAutoIngested: input.metadata?.isAutoIngested ?? false,
          ingestionRunId: input.metadata?.ingestionRunId ?? null,
          discoverySource: input.metadata?.discoverySource ?? "manual",
        };

        console.log("[ArticleDB] Prepared article for database insert:", {
          slug: newArticle.slug,
          titleLength: newArticle.title.length,
          contentLength: newArticle.content.length,
          toolMentionsCount: Array.isArray(newArticle.toolMentions)
            ? newArticle.toolMentions.length
            : 0,
          toolMentionsWithIds: Array.isArray(newArticle.toolMentions)
            ? newArticle.toolMentions.filter((m: any) => m.toolId).length
            : 0,
          companyMentionsCount: Array.isArray(newArticle.companyMentions)
            ? newArticle.companyMentions.length
            : 0,
          importanceScore: newArticle.importanceScore,
          sentimentScore: newArticle.sentimentScore,
          author: newArticle.author,
        });

        const article = await this.articlesRepo.createArticle(newArticle);

        // Create processing log after article is created
        processingLog = await this.articlesRepo.createProcessingLog({
          articleId: article.id,
          action: "ingest",
          status: "started",
          performedBy: "admin",
          // #132: record which date signal won, and the two it beat, so a
          // stale insert stays auditable per article rather than only
          // inferable from the run row.
          debugInfo: {
            publishedDateSource: effectivePublishedDate.source,
            effectivePublishedDate: effectivePublishedDate.date?.toISOString() ?? null, // #590
            searchPublishedDate: input.metadata?.publishedDate ?? null,
            articlePublishedDate: analysis.published_date ?? null,
            discoveredVia: input.metadata?.discoveredVia ?? null,
          },
        });

        // Create new companies if needed (only if article was saved)
        if (!input.dryRun && article?.id && newCompanies) {
          for (const company of newCompanies) {
            // Company should always be an object per DryRunResult type
            const companyName = company.name;
            const companyWebsite = company.website;

            try {
              await this.articlesRepo.createAutoCompany(
                {
                  name: companyName,
                  slug: companyName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
                  website: companyWebsite,
                },
                article.id
              );
            } catch (companyError) {
              console.error(`[ArticleDB] Failed to create company ${companyName}:`, companyError);
              // Continue with other companies even if one fails
            }
          }
        }

        // Create new tools if needed (only if article was saved)
        if (!input.dryRun && article?.id && newTools) {
          for (const tool of newTools) {
            // Tool should always be an object per DryRunResult type
            const toolName = tool.name;
            const toolCategory = tool.category || "other";
            const toolCompanyId = tool.companyId;

            try {
              await this.articlesRepo.createAutoTool(
                {
                  name: toolName,
                  slug: toolName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
                  category: toolCategory,
                  companyId: toolCompanyId,
                },
                article.id
              );
            } catch (toolError) {
              console.error(`[ArticleDB] Failed to create tool ${toolName}:`, toolError);
              // Continue with other tools even if one fails
            }
          }
        }

        // Apply ranking changes
        const rankingChanges: NewArticleRankingsChange[] = (
          predictedChanges as RankingChange[]
        ).map((change: RankingChange) => ({
          articleId: article.id,
          toolId: change.toolId,
          toolName: change.toolName,
          articleUrl: article.sourceUrl || null,
          metricChanges: change.metrics,
          oldRank: change.currentRank,
          newRank: change.predictedRank,
          rankChange: change.rankChange,
          oldScore: change.currentScore?.toString() || "0",
          newScore: change.predictedScore?.toString() || "0",
          scoreChange: change.scoreChange?.toString() || "0",
          changeType:
            (change.scoreChange || 0) > 0
              ? "increase"
              : (change.scoreChange || 0) < 0
                ? "decrease"
                : "no_change",
          changeReason: `Article ingestion: ${analysis.title}`,
          isApplied: true,
        }));

        if (rankingChanges.length > 0) {
          await this.articlesRepo.saveRankingChanges(rankingChanges);

          // Apply the changes to the actual rankings
          await this.applyRankingChanges(rankingChanges);
        }

        // Mark article as processed
        await this.articlesRepo.updateArticle(article.id, {
          isProcessed: true,
          processedAt: new Date(),
        });

        // Expose the number of ranking changes actually applied so callers
        // (e.g. AutomatedIngestionService) can record an accurate
        // rankingChanges metric for live runs instead of always logging 0.
        // Non-enumerable to avoid altering the persisted/serialized Article shape.
        Object.defineProperty(article, "rankingChangesApplied", {
          value: rankingChanges.length,
          enumerable: false,
        });

        // #132: same non-enumerable channel, so AutomatedIngestionService can
        // record which date signal won in the run's candidate_outcomes without
        // changing the persisted/serialized Article shape.
        Object.defineProperty(article, "publishedDateSource", {
          value: effectivePublishedDate.source,
          enumerable: false,
        });

        // Update processing log
        if (processingLog) {
          await this.articlesRepo.updateProcessingLog(processingLog.id, {
            status: "completed",
            completedAt: new Date(),
            durationMs: Date.now() - startTime,
            toolsAffected: (predictedChanges as RankingChange[]).length,
            companiesAffected: newCompanies?.length || 0,
            rankingsChanged: rankingChanges.length,
          });
        }

        return article;
      }
    } catch (error) {
      // Update processing log with error if it exists
      if (processingLog) {
        await this.articlesRepo.updateProcessingLog(processingLog.id, {
          status: "failed",
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
          errorMessage: error instanceof Error ? error.message : "Unknown error",
        });
      }

      throw error;
    }
  }

  /**
   * Update an article (text only, no recalculation)
   */
  async updateArticle(
    articleId: string,
    updates: Partial<Pick<Article, "title" | "summary" | "content" | "tags" | "category">>
  ): Promise<Article> {
    const article = await this.articlesRepo.updateArticle(articleId, updates);
    if (!article) {
      throw new Error("Article not found");
    }
    return article;
  }

  /**
   * Recalculate rankings for an article
   */
  async recalculateArticleRankings(articleId: string): Promise<void> {
    const startTime = Date.now();

    // Create processing log
    const processingLog = await this.articlesRepo.createProcessingLog({
      articleId,
      action: "recalculate",
      status: "started",
      performedBy: "admin",
    });

    try {
      // Get the article
      const article = await this.articlesRepo.getArticleById(articleId);
      if (!article) {
        throw new Error("Article not found");
      }

      // Re-analyze the content
      const analysis = await this.aiAnalyzer.analyzeContent(article.content, {
        url: article.sourceUrl || undefined,
        fileName: article.fileName || undefined,
        author: article.author || undefined,
      }, RECALCULATE_ANALYSIS_OPTIONS);

      // Get all tools and current rankings
      const allTools = await this.getAllTools();
      const currentRankings = await this.getCurrentRankings();

      // Calculate new changes
      const predictedChanges = this.rankingsCalculator.calculateRankingChanges(
        analysis,
        allTools,
        currentRankings
      );

      // Rollback old changes
      await this.articlesRepo.rollbackArticleRankings(articleId);

      // Apply new changes
      const rankingChanges: NewArticleRankingsChange[] = predictedChanges.map((change) => ({
        articleId,
        toolId: change.toolId,
        toolName: change.toolName,
        articleUrl: article.sourceUrl || null,
        metricChanges: change.metrics,
        oldRank: change.currentRank,
        newRank: change.predictedRank,
        rankChange: change.rankChange,
        oldScore: change.currentScore?.toString() || "0",
        newScore: change.predictedScore?.toString() || "0",
        scoreChange: change.scoreChange?.toString() || "0",
        changeType:
          (change.scoreChange || 0) > 0
            ? "increase"
            : (change.scoreChange || 0) < 0
              ? "decrease"
              : "no_change",
        changeReason: `Recalculation: ${article.title}`,
        isApplied: true,
      }));

      if (rankingChanges.length > 0) {
        await this.articlesRepo.saveRankingChanges(rankingChanges);
        await this.applyRankingChanges(rankingChanges);
      }

      // Update processing log
      await this.articlesRepo.updateProcessingLog(processingLog.id, {
        status: "completed",
        completedAt: new Date(),
        durationMs: Date.now() - startTime,
        rankingsChanged: rankingChanges.length,
      });
    } catch (error) {
      // Update processing log with error
      await this.articlesRepo.updateProcessingLog(processingLog.id, {
        status: "failed",
        completedAt: new Date(),
        durationMs: Date.now() - startTime,
        errorMessage: error instanceof Error ? error.message : "Unknown error",
      });

      throw error;
    }
  }

  /**
   * Cache for storing AI analysis results to avoid duplicate calls
   */
  private recalculationCache: Map<string, { analysis: any; timestamp: number }> = new Map();
  private readonly CACHE_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes

  /**
   * Recalculate rankings for an article with progress tracking
   */
  async recalculateArticleRankingsWithProgress(
    articleId: string,
    progressCallback?: (progress: number, step: string) => void,
    options?: { dryRun?: boolean; useCachedAnalysis?: boolean }
  ): Promise<{
    changes: Array<{
      tool: string;
      oldScore: number;
      newScore: number;
      change: number;
      oldRank?: number;
      newRank?: number;
    }>;
    summary: {
      totalToolsAffected: number;
      averageScoreChange: number;
    };
    article?: Article;
    analysis?: any;
  }> {
    const startTime = Date.now();
    const isDryRun = options?.dryRun || false;
    const useCachedAnalysis = options?.useCachedAnalysis || false;

    // Send initial progress
    progressCallback?.(0, isDryRun ? "Starting preview..." : "Starting recalculation...");

    // IMPORTANT: Do NOT create processing log for dry runs
    // This prevents any database modifications during preview
    let processingLog: ArticleProcessingLog | null = null;

    try {
      // Get the article
      progressCallback?.(10, "Loading article from database...");
      const article = await this.articlesRepo.getArticleById(articleId);
      if (!article) {
        throw new Error("Article not found");
      }

      let analysis: any; // Keep as any for compatibility with existing RankingsCalculator

      // Check if we should use cached analysis
      if (useCachedAnalysis) {
        const cached = this.recalculationCache.get(articleId);
        if (cached && Date.now() - cached.timestamp < this.CACHE_EXPIRY_MS) {
          progressCallback?.(30, "Using cached AI analysis...");
          analysis = cached.analysis;
        }
      }

      // If no cached analysis or not using cache, re-analyze
      if (!analysis) {
        progressCallback?.(30, "Analyzing content with AI...");
        analysis = await this.aiAnalyzer.analyzeContent(article.content, {
          url: article.sourceUrl || undefined,
          fileName: article.fileName || undefined,
          author: article.author || undefined,
        }, RECALCULATE_ANALYSIS_OPTIONS);

        // Cache the analysis for potential apply operation
        this.recalculationCache.set(articleId, {
          analysis,
          timestamp: Date.now(),
        });
      }

      // Ensure analysis is available
      if (!analysis) {
        throw new Error("Failed to obtain article analysis");
      }

      // Get all tools and current rankings
      progressCallback?.(50, "Loading all tools and rankings...");
      const allTools = await this.getAllTools();
      const currentRankings = await this.getCurrentRankings();

      // Calculate new changes
      progressCallback?.(60, "Calculating ranking changes...");
      const predictedChanges = this.rankingsCalculator.calculateRankingChanges(
        analysis,
        allTools,
        currentRankings
      );

      // For dry run, stop here and return preview results
      if (isDryRun) {
        progressCallback?.(100, "Preview complete!");

        // Format preview results
        const changes = predictedChanges.map((change) => ({
          tool: change.toolName,
          oldScore: change.currentScore || 0,
          newScore: change.predictedScore || 0,
          change: change.scoreChange || 0,
          oldRank: change.currentRank,
          newRank: change.predictedRank,
        }));

        const summary = {
          totalToolsAffected: changes.length,
          averageScoreChange:
            changes.length > 0 ? changes.reduce((sum, c) => sum + c.change, 0) / changes.length : 0,
        };

        // Return preview results WITHOUT any database modifications
        return { changes, summary, article, analysis };
      }

      // ==== ACTUAL APPLICATION PHASE (non-dry run) ====
      // Only create processing log when actually applying changes
      processingLog = await this.articlesRepo.createProcessingLog({
        articleId,
        action: "recalculate",
        status: "started",
        performedBy: "admin",
      });

      // Continue with actual application of changes for non-dry run
      progressCallback?.(70, "Rolling back previous changes...");
      await this.articlesRepo.rollbackArticleRankings(articleId);

      // Apply new changes
      progressCallback?.(80, "Applying new ranking changes...");
      const rankingChanges: NewArticleRankingsChange[] = predictedChanges.map((change) => ({
        articleId,
        toolId: change.toolId,
        toolName: change.toolName,
        articleUrl: article.sourceUrl || null,
        metricChanges: change.metrics,
        oldRank: change.currentRank,
        newRank: change.predictedRank,
        rankChange: change.rankChange,
        oldScore: change.currentScore?.toString() || "0",
        newScore: change.predictedScore?.toString() || "0",
        scoreChange: change.scoreChange?.toString() || "0",
        changeType:
          (change.scoreChange || 0) > 0
            ? "increase"
            : (change.scoreChange || 0) < 0
              ? "decrease"
              : "no_change",
        changeReason: `Recalculation: ${article.title}`,
        isApplied: true,
      }));

      if (rankingChanges.length > 0) {
        await this.articlesRepo.saveRankingChanges(rankingChanges);
        await this.applyRankingChanges(rankingChanges);
      }

      progressCallback?.(90, "Finalizing changes...");

      // Update processing log
      if (processingLog) {
        await this.articlesRepo.updateProcessingLog(processingLog.id, {
          status: "completed",
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
          rankingsChanged: rankingChanges.length,
        });
      }

      progressCallback?.(100, "Recalculation complete!");

      // Clear the cache after successful application
      this.recalculationCache.delete(articleId);

      // Format and return results using original predictedChanges data
      const changes = predictedChanges.map((change) => ({
        tool: change.toolName,
        oldScore: change.currentScore || 0,
        newScore: change.predictedScore || 0,
        change: change.scoreChange || 0,
        oldRank: change.currentRank,
        newRank: change.predictedRank,
      }));

      const summary = {
        totalToolsAffected: changes.length,
        averageScoreChange:
          changes.length > 0 ? changes.reduce((sum, c) => sum + c.change, 0) / changes.length : 0,
      };

      return { changes, summary };
    } catch (error) {
      // Update processing log with error (only for non-dry runs)
      if (processingLog) {
        await this.articlesRepo.updateProcessingLog(processingLog.id, {
          status: "failed",
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
          errorMessage: error instanceof Error ? error.message : "Unknown error",
        });
      }

      throw error;
    }
  }

  /**
   * Delete article and rollback its ranking changes
   */
  async deleteArticle(articleId: string): Promise<void> {
    const startTime = Date.now();

    // Create processing log
    const processingLog = await this.articlesRepo.createProcessingLog({
      articleId,
      action: "delete",
      status: "started",
      performedBy: "admin",
    });

    try {
      // Get the article
      const article = await this.articlesRepo.getArticleById(articleId);
      if (!article) {
        throw new Error("Article not found");
      }

      // #480: revert only this article's own applied deltas, mark them rolled back and
      // soft-delete, all in one transaction; an error aborts the delete and surfaces.
      // No restore from article.rankingsSnapshot: a whole-board overwrite would erase
      // later changes from other articles and the monthly job.
      if (!this.db) throw new Error("Database connection not available");
      let rolledBack = 0;
      let missingTools: string[] = [];
      await this.db.transaction(async (tx) => {
        ({ rolledBack, missingTools } = await revertArticleAndSoftDelete(
          createDeleteRevertStore(tx),
          articleId
        ));
      });

      // Update processing log
      await this.articlesRepo.updateProcessingLog(processingLog.id, {
        status: "completed",
        completedAt: new Date(),
        durationMs: Date.now() - startTime,
        rankingsChanged: rolledBack,
        debugInfo: { rolledBackChanges: rolledBack, missingTools },
      });
    } catch (error) {
      // Update processing log with error
      await this.articlesRepo.updateProcessingLog(processingLog.id, {
        status: "failed",
        completedAt: new Date(),
        durationMs: Date.now() - startTime,
        errorMessage: error instanceof Error ? error.message : "Unknown error",
      });

      throw error;
    }
  }

  /**
   * Get all tools from database for matching purposes
   * Returns ALL tools (54+), not just ranked ones (5)
   */
  private async getAllTools(): Promise<CurrentRanking[]> {
    if (!this.db) {
      console.log("[ArticleDatabaseService] No database connection, returning empty array");
      return [];
    }

    try {
      // Get all active tools from the tools table
      const allTools = await this.db
        .select({
          id: tools.id,
          name: tools.name,
          slug: tools.slug,
          baselineScore: tools.baselineScore,
          deltaScore: tools.deltaScore,
        })
        .from(tools)
        .where(eq(tools.status, "active"));

      const mappedTools: CurrentRanking[] = allTools.map((tool) => {
        // Calculate current score from baseline + delta
        // Both baselineScore and deltaScore are JSONB objects with structure: { overallScore: number, ... }
        const baselineScore = (tool.baselineScore as any)?.overallScore ?? 0;
        const deltaScore = (tool.deltaScore as any)?.overallScore ?? 0;
        const currentScore = baselineScore + deltaScore;

        return {
          id: tool.id,
          tool_id: tool.id,
          tool_name: tool.name,
          name: tool.name,
          rank: 999, // Default rank for unranked tools
          score: currentScore,
          metrics: {},
        };
      });

      console.log(
        `[ArticleDatabaseService] Loaded ${mappedTools.length} tools from database for matching`
      );
      return mappedTools;
    } catch (error) {
      console.error("[ArticleDatabaseService] Failed to load all tools:", error);
      return [];
    }
  }

  /**
   * Get current rankings from database.
   *
   * #185: the union of every list's current board, never the combined board. A tool is
   * ranked in at most one list, and its `rank` is its rank within that list. A
   * failed read throws, so no caller builds a snapshot or a change from missing ranks.
   * Test: `tests/unit/list-boards-185.test.ts`.
   */
  private async getCurrentRankings(): Promise<CurrentRanking[]> {
    // First try to get from database
    if (this.db) {
      try {
        const listRows = await this.db.select().from(rankings).where(currentListBoardsWhere());

        if (listRows.length > 0) {
          // #256: each row is a bare array (cron) or `{ rankings: [...] }`.
          const rankingArray: any[] = listBoardEntries(listRows);

          console.log(
            "[ArticleDatabaseService] Sample raw ranking data:",
            JSON.stringify(rankingArray[0])
          );

          // Fix Bug 2: Get tool names from database using JOIN
          const toolIds = rankingArray.map((r) => r.tool_id).filter(Boolean);

          let toolMap = new Map<string, string>();
          if (toolIds.length > 0) {
            const toolsData = await this.db!
              .select()
              .from(tools)
              .where(inArray(tools.id, toolIds));

            toolMap = new Map(toolsData.map((t) => [t.id, t.name]));
            console.log(
              `[ArticleDatabaseService] Fetched ${toolsData.length} tool names from database`
            );
          }

          const mappedRankings: CurrentRanking[] = rankingArray.map((item, index) => ({
            id: String(item.tool_id ?? `unknown_${index}`),
            tool_id: String(item.tool_id ?? `unknown_${index}`),
            tool_name: toolMap.get(item.tool_id) || item.tool_slug || "Unknown Tool",
            name: toolMap.get(item.tool_id) || item.tool_slug || "Unknown Tool",
            // #185: the stored rank within the tool's list; the array index spans lists.
            rank: typeof item.rank === "number" ? item.rank : typeof item.position === "number" ? item.position : index + 1,
            score: typeof item.score === "number" ? item.score : 0,
            metrics: item.factor_scores || {},
          }));

          console.log(
            `[ArticleDatabaseService] Found ${mappedRankings.length} rankings in database`
          );
          console.log(
            "[ArticleDatabaseService] Sample tool names from DB:",
            mappedRankings.slice(0, 3).map((r: CurrentRanking) => r.tool_name)
          );
          return mappedRankings;
        }
      } catch (error) {
        // #185: fail closed. An empty rank set would be written into snapshots and changes.
        console.error("[ArticleDatabaseService] Current list boards could not be read:", error);
        throw error;
      }
      // #185: the database answered with no current list board. Refuse: snapshots and
      // rank changes recorded against an empty rank set would be wrong data.
      throw new NoCurrentListBoardsError("ArticleDatabaseService");
    }

    // Return empty array when DB is unavailable and no static file exists
    console.log("[ArticleDatabaseService] No rankings available, returning empty array");
    return [];
  }

  /**
   * Get existing tool names from database
   */
  private async getExistingToolNames(): Promise<string[]> {
    // First try to get from database
    if (this.db) {
      try {
        const allTools = await this.db.select({ name: tools.name }).from(tools);
        if (allTools && allTools.length > 0) {
          console.log(`[ArticleDatabaseService] Found ${allTools.length} tools in database`);
          return allTools.map((t) => t.name);
        }
      } catch (error) {
        console.warn(
          "[ArticleDatabaseService] Database query failed, falling back to static data:",
          error
        );
      }
    }

    // Return known tools as a fallback when DB is unavailable
    console.log("[ArticleDatabaseService] Using known tools list as fallback");
    return [
      "Claude Code",
      "GitHub Copilot",
      "Cursor",
      "ChatGPT Canvas",
      "v0",
      "Kiro",
      "Windsurf",
      "Google Jules",
      "Amazon Q Developer",
      "Lovable",
      "Aider",
      "Tabnine",
      "Bolt.new",
      "Augment Code",
      "Google Gemini Code Assist",
      "Replit Agent",
      "Zed",
      "OpenAI Codex",
      "Devin",
      "Continue",
      "Claude.AI", // #314: was "Claude Artifacts"
      "Sourcegraph Cody",
      "Cline",
      "OpenHands",
      "JetBrains AI Assistant",
      "Qodo Gen",
      "CodeRabbit",
      "Snyk Code",
      "Microsoft IntelliCode",
      "Sourcery",
      "Diffblue Cover",
    ];
  }

  /**
   * Get existing company names from database
   */
  private async getExistingCompanyNames(): Promise<string[]> {
    // First try to get from database
    if (this.db) {
      try {
        const allCompanies = await this.db.select({ name: companies.name }).from(companies);
        if (allCompanies && allCompanies.length > 0) {
          console.log(
            `[ArticleDatabaseService] Found ${allCompanies.length} companies in database`
          );
          return allCompanies.map((c) => c.name);
        }
      } catch (error) {
        console.warn(
          "[ArticleDatabaseService] Database query failed for companies, using fallback:",
          error
        );
      }
    }

    // Fallback to known companies for dry runs or when DB is unavailable
    console.log("[ArticleDatabaseService] Using known company list");
    return [
      "Anthropic",
      "OpenAI",
      "Google",
      "Microsoft",
      "GitHub",
      "Amazon",
      "Replit",
      "Cognition",
      "Cursor",
      "Codeium",
      "Vercel",
      "Sourcegraph",
      "Continue",
      "JetBrains",
      "Qodo",
      "CodeRabbit",
      "Stackblitz",
      "Augment",
      "Lovable",
      "Zed",
      "Kiro",
      "Snyk",
      "Sourcery",
      "Diffblue",
    ];
  }

  /**
   * Create a snapshot of current rankings
   */
  private async createRankingsSnapshot(): Promise<RankingsSnapshot> {
    const currentRankings = await this.getCurrentRankings();
    return {
      timestamp: new Date().toISOString(),
      rankings: currentRankings,
    };
  }

  /**
   * Apply ranking changes to the database
   */
  private async applyRankingChanges(
    changes: (ArticleRankingsChange | NewArticleRankingsChange)[]
  ): Promise<void> {
    if (!this.db) {
      console.log("[ArticleDatabaseService] No database connection for applying changes");
      return;
    }

    console.log(`[ArticleDatabaseService] Applying ${changes.length} ranking changes to tools table`);

    // Group changes by tool_id for batch processing
    const changesByToolId = new Map<string, (ArticleRankingsChange | NewArticleRankingsChange)[]>();
    for (const change of changes) {
      const toolId = change.toolId;
      if (!toolId) continue;

      if (!changesByToolId.has(toolId)) {
        changesByToolId.set(toolId, []);
      }
      changesByToolId.get(toolId)!.push(change);
    }

    // Apply changes to each tool
    for (const [toolId, toolChanges] of changesByToolId.entries()) {
      try {
        // Get the current tool data
        const [currentTool] = await this.db
          .select({
            id: tools.id,
            baselineScore: tools.baselineScore,
            deltaScore: tools.deltaScore,
          })
          .from(tools)
          .where(eq(tools.id, toolId))
          .limit(1);

        if (!currentTool) {
          console.warn(`[ArticleDatabaseService] Tool not found: ${toolId}`);
          continue;
        }

        // Get the latest change (they should all have the same new score)
        const latestChange = toolChanges[toolChanges.length - 1]!;
        const newScore = parseFloat(latestChange.newScore ?? '0');

        // Calculate what the delta should be to achieve the new score
        const baselineScore = (currentTool.baselineScore as any)?.overallScore ?? 0;
        const requiredDelta = newScore - baselineScore;

        // Update the tool's deltaScore
        const updatedDeltaScore = {
          ...(currentTool.deltaScore as object || {}),
          overallScore: requiredDelta,
        };

        // Also update currentScore for caching
        const updatedCurrentScore = {
          ...(currentTool.deltaScore as object || {}),
          overallScore: newScore,
        };

        await this.db
          .update(tools)
          .set({
            deltaScore: updatedDeltaScore,
            currentScore: updatedCurrentScore,
            scoreUpdatedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(tools.id, toolId));

        console.log(
          `[ArticleDatabaseService] Updated tool ${toolId}: baseline=${baselineScore}, delta=${requiredDelta}, new=${newScore}`
        );
      } catch (error) {
        console.error(`[ArticleDatabaseService] Error updating tool ${toolId}:`, error);
        // Continue with other tools even if one fails
      }
    }

    console.log(`[ArticleDatabaseService] Successfully applied changes to ${changesByToolId.size} tools`);
  }
}
