/**
 * Article Ingestion Service
 * Handles content extraction, analysis, and storage of articles
 */

import { z } from "zod";
import { currentListBoardsWhere, listBoardEntries, NoCurrentListBoardsError } from "@/lib/rankings/list-boards";
import type { Article, DryRunResult, IngestedArticle } from "@/lib/db/article-schema";
import { rankings } from "@/lib/db/schema";
import { getDb } from "@/lib/db/connection";
import { getOpenRouterApiKey } from "@/lib/startup-validation";
import { getOpenRouterModel } from "@/lib/services/openrouter-model";
import { ProviderApiError } from "@/lib/services/provider-api-error"; // #367
// #122: post-processes the model's Related Links block against what it was
// actually shown — see the call site in AIAnalyzer.analyzeContent.
import { sanitizeRelatedLinksBlock } from "@/lib/article-content-links";
import { extractJsonObject, readCompletion } from "@/lib/services/llm-completion";
import { OPENROUTER_USAGE_REQUEST, recordOpenRouterUsage } from "@/lib/services/provider-usage"; // #325
// #179: the one-paragraph summary rule every prompt site below interpolates.
import {
  assertNotDegradedOutput, // #521
  countWords,
  SUMMARY_PROMPT_RULE,
  SUMMARY_RETRY_BACKOFF_MS,
  SummaryRejectedError,
  validateSummary,
} from "@/lib/article-summary";
import { jinaReaderService } from "./jina-reader.service";
import { pageHtmlCache } from "./page-html-cache"; // #516
import {
  fetchPublicHtml,
  INSERT_PAGE_FETCH_MAX_BYTES,
  PAGE_FETCH_MAX_BYTES,
  PageFetchRefusedError,
} from "./public-page-fetch"; // #516, #575
import { assertArticleBody } from "./article-body-guard"; // #477
import { previewPublishedDate } from "./published-date-resolver"; // #586
import {
  extractPagePublishedDate,
  PAGE_DATE_UNAVAILABLE,
  type PageDateSignal,
  pageStatesDate,
  parsePageDate,
} from "./page-published-date"; // #536, #588
import { htmlBlocks, manualPageDate, pageStatesPublicationDate, textBlocks } from "./publication-byline"; // #595
import { mapToolMentionsToCatalogue, type ToolMappingReport } from "./tool-mention-catalogue"; // #187

// Validation schemas
export const ArticleIngestionSchema = z
  .object({
    input: z.string().min(1).optional(),
    type: z.enum(["url", "text", "file", "preprocessed"]),
    preprocessedData: z.any().optional(), // For reusing preview data
    fileName: z.string().optional(),
    mimeType: z.string().optional(),
    dryRun: z.boolean().default(false),
    metadata: z
      .object({
        author: z.string().optional(),
        publishedDate: z.string().optional(),
        category: z.string().optional(),
        tags: z.array(z.string()).optional(),
        isAutoIngested: z.boolean().optional(),
        ingestionRunId: z.string().optional(),
        discoverySource: z.string().optional(),
        // #132: which discovery pass found this candidate, and when the run
        // discovered it. resolveEffectivePublishedDate() needs both to decide
        // whether the run clock may stand in for a missing article date.
        discoveredVia: z.enum(["recency", "window"]).optional(),
        discoveredAt: z.string().optional(),
        // #132: the run's own freshness window. Absent for a manual admin
        // ingest, where the resolver's RESOLVER_WINDOW_DAYS default applies.
        windowDays: z.number().int().positive().optional(),
      })
      .optional(),
  })
  .refine(
    (data) => {
      // If type is preprocessed, we need preprocessedData
      if (data.type === "preprocessed") {
        return !!data.preprocessedData;
      }
      // Otherwise, we need input
      return !!data.input;
    },
    {
      message: "Either input or preprocessedData is required based on type",
    }
  );

export type ArticleIngestionInput = z.infer<typeof ArticleIngestionSchema>;

// AI Analysis Response Schema
const AIAnalysisSchema = z.object({
  title: z.string(),
  summary: z.string(),
  rewritten_content: z.string().optional(),
  source: z.string().optional(),
  url: z.string().optional().nullable(),
  published_date: z.string().optional(),
  category: z.string().optional(),
  tags: z.array(z.string()),
  tool_mentions: z.array(
    z.object({
      tool: z.string(),
      context: z.string(),
      sentiment: z.number().min(-1).max(1),
      relevance: z.number().min(0).max(1),
    })
  ),
  company_mentions: z.array(
    z.object({
      company: z.string(),
      context: z.string(),
      tools: z.array(z.string()).optional(),
    })
  ),
  overall_sentiment: z.number().min(-1).max(1),
  importance_score: z.number().min(0).max(10),
  key_insights: z.array(z.string()),
  ranking_impacts: z
    .object({
      likely_winners: z.array(z.string()),
      likely_losers: z.array(z.string()),
      emerging_tools: z.array(z.string()),
    })
    .optional(),
});

type AIAnalysisResult = z.infer<typeof AIAnalysisSchema>;

// #187: ToolMapper (a hard-coded alias list and fuzzy matcher) is removed; tool mentions map through
// the tools catalogue in lib/services/tool-mention-catalogue.ts.

/** An analysis with the model id and the catalogue mapping report (#187). */
type AnalyzedArticle = AIAnalysisResult & { model: string; toolMapping: ToolMappingReport };

/** Request headers of every raw page fetch: the insert path's and the page-date probe's. */
const PAGE_REQUEST_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; AINewsBot/1.0; +https://ai-power-ranking.com)",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

/**
 * #536: `pageDate` is the date the fetched page states; null when it names
 * none; PAGE_DATE_UNAVAILABLE when Jina gave no date and the raw page fetch failed.
 */
type UrlExtraction = {
  content: string;
  links: Array<{ href: string; text: string }>;
  pageDate: PageDateSignal;
  /** #595: builds the page's text blocks. Only a manual ingest calls it; `content` stays flat. */
  blocks: () => string[];
};

/**
 * Content Extraction Service
 */
export class ContentExtractor {
  /**
   * Extract content from URL
   * Uses Jina Reader API with fallback to basic HTML fetch
   * #575: `maxBytes` caps the raw page read; the default is the probe's 2 MB (PAGE_FETCH_MAX_BYTES),
   * which every automated (cron) insert uses. Only a manual ingest passes INSERT_PAGE_FETCH_MAX_BYTES.
   */
  async extractFromUrl(url: string, options: { maxBytes?: number } = {}): Promise<UrlExtraction> {
    const result = await this.extractRawFromUrl(url, options.maxBytes ?? PAGE_FETCH_MAX_BYTES);
    // #477: every URL ingest path (automated run, ArticleIngestionService, admin
    // route via ArticleDatabaseService) reaches here; refuse an empty or banner body.
    assertArticleBody(result.content);
    return result;
  }

  private async extractRawFromUrl(url: string, maxBytes: number): Promise<UrlExtraction> {
    console.log(`[ContentExtractor] Fetching content from URL: ${url}`);

    // Try Jina Reader first if available
    if (jinaReaderService.isAvailable()) {
      try {
        console.log("[ContentExtractor] Attempting Jina Reader API");
        const result = await jinaReaderService.fetchArticle(url);

        if (result.content && result.content.length > 100) {
          console.log("[ContentExtractor] Jina Reader success:", {
            contentLength: result.content.length,
            title: result.metadata.title,
          });

          // Jina returns markdown content without HTML, so no links to extract
          // #536: Jina's date is its `data.publishedTime`; without one, read the raw page's own date.
          const jinaDate = result.metadata.pagePublishedTime
            ? parsePageDate(result.metadata.pagePublishedTime)
            : null;
          return {
            content: result.content.substring(0, 15000),
            links: [],
            pageDate: jinaDate
              ? { value: jinaDate.toISOString(), strength: "structured" }
              : await this.fetchPageDate(url, maxBytes),
            blocks: () => textBlocks(result.content), // #595
          };
        }
      } catch (error) {
        console.warn(
          "[ContentExtractor] Jina Reader failed, falling back to HTML fetch:",
          error instanceof Error ? error.message : "Unknown error"
        );
        // Fall through to basic fetch
      }
    }

    // Fallback: Basic HTML fetch
    try {
      console.log("[ContentExtractor] Using basic HTML fetch");
      const html = await this.fetchHtml(url, maxBytes); // #536: shared with fetchPageDate

      // Extract links BEFORE stripping HTML
      const links = this.extractLinksFromHtml(html);
      console.log(`[ContentExtractor] Extracted ${links.length} links from HTML`);

      // Enhanced HTML content extraction
      const content = this.extractTextFromHtml(html);

      // Limit content length for processing
      return {
        content: content.substring(0, 15000),
        links: links.slice(0, 50), // Limit to 50 most important links
        pageDate: extractPagePublishedDate(html), // #536: checked against the search date at insert
        blocks: () => htmlBlocks(this.articleHtml(html)), // #595
      };
    } catch (error) {
      console.error(`[ContentExtractor] Error fetching URL: ${error}`);
      throw new Error(
        `Failed to extract content from URL: ${error instanceof Error ? error.message : "Unknown error"}`
      );
    }
  }

  /**
   * Fetches the raw page HTML; throws on a network error or a non-2xx status.
   * #516: a page `probePageDate` already fetched is served once from the cache, not fetched again.
   * #575: public hosts only and a capped body, like the probe; a refusal throws, so nothing is inserted.
   */
  private async fetchHtml(url: string, maxBytes: number): Promise<string> {
    const probed = pageHtmlCache.take(url);
    if (probed !== undefined) return probed;

    // #575: a plain `fetch` read any size of body and followed redirects to private addresses.
    return fetchPublicHtml(url, {
      headers: PAGE_REQUEST_HEADERS,
      timeoutMs: 15_000,
      maxBytes, // #575: 2 MB on the cron path; a manual ingest may pass more
    });
  }

  /**
   * Why: #516 — the page's own date decides staleness, and it was read only at insert, after
   * the paid LLM calls.
   * What: Fetches the page once through `fetchPublicHtml` (public hosts only, capped body), caches the
   * HTML for the insert path's later read, and returns the page's date signal. A failed or refused
   * fetch returns PAGE_DATE_UNAVAILABLE, never throws: the candidate is kept and counted.
   * Test: `tests/unit/page-date-gate-516.test.ts`, `tests/unit/public-page-fetch-516.test.ts`.
   */
  async probePageDate(url: string): Promise<PageDateSignal> {
    try {
      const html = await fetchPublicHtml(url, { headers: PAGE_REQUEST_HEADERS, timeoutMs: 8_000 });
      pageHtmlCache.put(url, html);
      return extractPagePublishedDate(html);
    } catch (error) {
      if (error instanceof PageFetchRefusedError) {
        console.warn(`[ContentExtractor] Page date probe: ${error.message}`);
      }
      return PAGE_DATE_UNAVAILABLE;
    }
  }

  /**
   * #536: the Jina path's page-date read. A failed fetch returns
   * PAGE_DATE_UNAVAILABLE, never null, so the resolver rejects an automated
   * candidate instead of trusting its LLM date alone.
   */
  private async fetchPageDate(url: string, maxBytes: number): Promise<PageDateSignal> {
    try {
      return extractPagePublishedDate(await this.fetchHtml(url, maxBytes));
    } catch (error) {
      console.warn(
        "[ContentExtractor] Page date fetch failed after Jina read:",
        error instanceof Error ? error.message : "Unknown error"
      );
      return PAGE_DATE_UNAVAILABLE;
    }
  }

  /**
   * Extract content from file
   */
  async extractFromFile(
    base64Content: string,
    mimeType: string,
    fileName: string
  ): Promise<string> {
    console.log(`[ContentExtractor] Processing file: ${fileName} (${mimeType})`);

    const buffer = Buffer.from(base64Content, "base64");

    if (mimeType === "application/pdf") {
      return this.extractFromPdf(buffer);
    } else if (
      mimeType.startsWith("text/") ||
      mimeType === "application/json" ||
      fileName.endsWith(".md")
    ) {
      return buffer.toString("utf-8");
    } else if (
      mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    ) {
      return this.extractFromDocx(buffer);
    } else {
      throw new Error(`Unsupported file type: ${mimeType}`);
    }
  }

  /**
   * Extract links from HTML content
   */
  private extractLinksFromHtml(html: string): Array<{ href: string; text: string }> {
    const links: Array<{ href: string; text: string }> = [];
    const linkRegex = /<a\s+(?:[^>]*?\s+)?href=["']([^"']*)["'][^>]*>(.*?)<\/a>/gi;

    let match;
    while ((match = linkRegex.exec(html)) !== null) {
      const href = match[1];
      const rawText = match[2];

      // Clean the link text from HTML tags
      const text = rawText?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || "";

      // Filter out empty links, anchors, and javascript links
      if (href && !href.startsWith("#") && !href.startsWith("javascript:") && text) {
        links.push({ href, text });
      }
    }

    return links;
  }

  /**
   * Extract text from HTML content
   */
  private extractTextFromHtml(html: string): string {
    let text = this.articleHtml(html);

    // Remove remaining HTML tags
    text = text.replace(/<[^>]+>/g, " ");

    // Clean up whitespace
    text = text
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/\s+/g, " ")
      .trim();

    return text;
  }

  /** The HTML of the page's article, without scripts and styles; the whole page when no article is marked. */
  private articleHtml(html: string): string {
    // Remove script and style tags
    let text = html
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "");

    // Extract article content if possible (common article selectors)
    const articlePatterns = [
      /<article[^>]*>([\s\S]*?)<\/article>/gi,
      /<main[^>]*>([\s\S]*?)<\/main>/gi,
      /<div[^>]*class="[^"]*content[^"]*"[^>]*>([\s\S]*?)<\/div>/gi,
      /<div[^>]*class="[^"]*article[^"]*"[^>]*>([\s\S]*?)<\/div>/gi,
    ];

    for (const pattern of articlePatterns) {
      const match = pattern.exec(text);
      if (match?.[1]) {
        text = match[1];
        break;
      }
    }

    return text;
  }

  /**
   * Extract text from PDF
   */
  private async extractFromPdf(buffer: Buffer): Promise<string> {
    try {
      // Note: In production, you'd use a proper PDF library like pdf-parse
      // For now, return a placeholder or basic extraction
      console.log("[ContentExtractor] PDF extraction not fully implemented");

      // Basic text extraction attempt
      const text = buffer.toString("utf-8", 0, Math.min(buffer.length, 10000));
      const readable = text
        .replace(/[^\x20-\x7E\n\r\t]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      if (readable.length < 100) {
        throw new Error("Could not extract sufficient text from PDF");
      }

      return readable;
    } catch (error) {
      throw new Error(
        `PDF extraction failed: ${error instanceof Error ? error.message : "Unknown error"}`
      );
    }
  }

  /**
   * Extract text from DOCX
   */
  private async extractFromDocx(buffer: Buffer): Promise<string> {
    try {
      // Note: In production, you'd use a library like mammoth
      // For now, return a basic extraction
      console.log("[ContentExtractor] DOCX extraction not fully implemented");

      // Very basic extraction (DOCX files contain XML)
      const text = buffer.toString("utf-8");
      const matches = text.match(/<w:t[^>]*>([^<]+)<\/w:t>/g);

      if (matches) {
        const extracted = matches.map((match) => match.replace(/<[^>]+>/g, "")).join(" ");
        return extracted.substring(0, 15000);
      }

      throw new Error("Could not extract text from DOCX");
    } catch (error) {
      throw new Error(
        `DOCX extraction failed: ${error instanceof Error ? error.message : "Unknown error"}`
      );
    }
  }
}

/**
 * #172: completion budget for one article analysis. 4,000 truncated sonnet-5.5 replies.
 * #179: the summary shrank from 400-500 words to one 80-120 word paragraph, so the reply
 * is an 80-120 word summary plus an 800-1000 word rewrite (~1,100 words, ~1,500 tokens at
 * ~1.35 tokens per English word, more once JSON-escaped) and the mention arrays, insights
 * and tags (~800-1,000 tokens): ~2,500 tokens at the requested sizes. 6,500 gives 2.6x.
 */
export const ANALYSIS_MAX_TOKENS = 6500;

/**
 * AI Analysis Service
 */
export class AIAnalyzer {
  private apiKey: string;

  constructor() {
    this.apiKey = getOpenRouterApiKey();
  }

  /**
   * Analyze content with AI.
   *
   * #180: a summary that fails `validateSummary` is regenerated once after
   * `SUMMARY_RETRY_BACKOFF_MS`; a second failure throws `SummaryRejectedError`
   * (not wrapped, so the caller can mark the candidate rather than the run).
   * #521: a title or summary that says the body was unavailable, inferred from
   * the URL, or a consent dialog (or is blank) throws `SummaryRejectedError`
   * at once, without the retry.
   * Transport and parse errors are not retried here. A caller that never uses
   * the summary (admin recalculation) passes `{ validateSummary: false }`: no
   * check, no retry, no throw.
   */
  async analyzeContent(
    content: string,
    metadata?: {
      url?: string;
      fileName?: string;
      author?: string;
      links?: Array<{ href: string; text: string }>;
    },
    options: { validateSummary?: boolean } = {}
  ): Promise<AnalyzedArticle> {
    let result = await this.requestAnalysis(content, metadata);
    if (options.validateSummary === false) return result;
    assertNotDegradedOutput(result.title, result.summary, result.rewritten_content); // #521: no retry; #575: body too
    let failures = validateSummary(result.summary);
    if (failures.length === 0) return result;

    console.warn("[AIAnalyzer] Summary rejected; retrying once", { failures });
    await new Promise((resolve) => setTimeout(resolve, SUMMARY_RETRY_BACKOFF_MS));
    result = await this.requestAnalysis(content, metadata);
    assertNotDegradedOutput(result.title, result.summary, result.rewritten_content); // #521, #575
    failures = validateSummary(result.summary);
    if (failures.length > 0) {
      console.warn("[AIAnalyzer] Summary rejected after retry", { failures });
      throw new SummaryRejectedError(failures);
    }
    return result;
  }

  /** One OpenRouter analysis call; #180 wraps it with summary validation and the retry. */
  private async requestAnalysis(
    content: string,
    metadata?: {
      url?: string;
      fileName?: string;
      author?: string;
      links?: Array<{ href: string; text: string }>;
    }
  ): Promise<AnalyzedArticle> {
    console.log("[AIAnalyzer] Starting content analysis");

    // #179: both prompts state the summary rule only through SUMMARY_PROMPT_RULE.
    const systemPrompt = `You are an expert AI industry analyst specializing in AI tools, technologies, and market trends.
Your task is to analyze articles and extract structured information about AI tools, companies, and their potential impact on rankings.

Focus on:
1. Identifying ALL AI tools, models, and services mentioned - USE SPECIFIC PRODUCT NAMES when possible:
   - For OpenAI: "ChatGPT Canvas" for their code editor, "GPT-4" for the model, "OpenAI Codex" for Codex
   - For Anthropic: "Claude Code" for their coding tool, "Claude 3.5" for the model, "Claude.AI" for the Claude assistant app (formerly Claude Artifacts)
   - For Google: "Google Gemini Code Assist" for code assistance, "Google Jules" for their agent, "Gemini" for the model
   - For GitHub/Microsoft: "GitHub Copilot" (not just "Copilot"), "Microsoft IntelliCode"
   - For Amazon: "Amazon Q Developer" (evolved from CodeWhisperer)
   - For specific products: "Replit Agent", "Devin", "Cursor", "Windsurf", "v0", "Aider", etc.
   - When unsure, use the most specific name mentioned in the article
2. Understanding the context and sentiment around each tool
3. Identifying companies behind the tools
4. Predicting potential ranking impacts based on the news
5. Extracting key insights and trends
6. Creating CONCISE content:
   - Summary: ${SUMMARY_PROMPT_RULE}. This is the MAIN content readers will see
   - Rewritten content: Approximately 800-1000 words - Optional extended version for archival/reference
   - Include key analysis and context (be concise, not verbose)
   - #122: Only if directly story-relevant source links actually appear in the
     article text below, include them at the end — never invent, guess, or
     recall a publisher's typical links from your own knowledge, and never
     include navigation, footer, subscription, or sister-site links. It is
     correct to include none.
   - Be focused and informative - provide value without padding
   - CRITICAL: Never truncate mid-sentence. Always complete your thoughts and end with proper conclusion

CRITICAL COPYRIGHT & PARAPHRASING REQUIREMENTS:
- You MUST write all summaries and content in YOUR OWN ORIGINAL LANGUAGE
- NEVER copy sentences, phrases, or unique expressions verbatim from the source article
- Focus on extracting and reporting FACTS (factual information is not copyrightable)
- Avoid reproducing the author's creative expression, metaphors, unique phrasing, or editorial voice
- Paraphrase ALL information while maintaining accuracy - this is legal paraphrasing, not copying
- Add your own analytical perspective and industry context to make the content TRANSFORMATIVE
- The goal is to CREATE NEW VALUE through expert analysis, not merely condense the original

Be thorough and precise. Extract the exact tool names as mentioned, we'll handle normalization.

IMPORTANT: You MUST return ONLY a valid JSON object. Do not include any explanatory text before or after the JSON.`;

    // Format links for AI if available
    // #122: this used to say "preserve these in your rewritten content",
    // telling the model to keep every link unconditionally — including
    // navigation/footer chrome, since the extraction chain's basic-HTML
    // fallback pulls links from the WHOLE page, not just the article body.
    // These are candidates to choose from, not a preservation mandate.
    let linksContext = "";
    if (metadata?.links && metadata.links.length > 0) {
      linksContext =
        "\n\nLINKS FOUND ON THE SOURCE PAGE (candidates only — this list may include " +
        "site navigation, footer, or sister-site links that have nothing to do with this " +
        "story; only reuse an entry below if it is directly relevant to the story and you " +
        "would cite it as a reference):\n";
      metadata.links.slice(0, 20).forEach(link => {
        linksContext += `- [${link.text}](${link.href})\n`;
      });
    }

    // The `**Related Links:**` block requested in `rewritten_content` below is
    // how source links reach `article.content`. The news detail view strips
    // that heading from the rendered prose and re-renders the links once under
    // "Referenced Links" (see lib/article-content-links.ts). Dropping the
    // instruction would silently empty that section for newly ingested
    // articles.
    // #122: the block's own instructions constrain WHICH links may go in it
    // (see "rewritten_content" and "CRITICAL REQUIREMENTS" below) — prompt
    // compliance is reinforced, not replaced, by the deterministic
    // sanitizeRelatedLinksBlock() post-processing applied to the model's
    // response further down in this method.
    const userPrompt = `Analyze this article and extract comprehensive information:

${content.substring(0, 15000)}

${metadata?.url ? `Source URL: ${metadata.url}` : ""}
${metadata?.fileName ? `File: ${metadata.fileName}` : ""}${linksContext}

Return a detailed JSON analysis with this structure:
{
  "title": "Article title",
  "summary": "The main article content: ${SUMMARY_PROMPT_RULE}. State the news, its key facts and data, and why it matters, in a self-contained paragraph",
  "rewritten_content": "Optional extended version of approximately 800-1000 words with additional details that:\n- Covers important points from the source in more depth\n- Provides additional context and analysis\n- Explains implications for the AI industry\n- Maintains journalistic quality\n- If, and only if, one or more links from the article text or the candidate list above are directly relevant to THIS story, ends with them in markdown format:\n\n**Related Links:**\n- [Link Title](url)\n- [Another Link](url)\n\n  Never include navigation, footer, subscription/newsletter, \"about us\", or sister-site links. Never include a link you were not given above or that does not appear in the article text. Omit the \"Related Links:\" block entirely when nothing qualifies.",
  "source": "Publication or domain",
  "url": "Source URL if available",
  "published_date": "YYYY-MM-DD format",
  "category": "AI category (e.g., 'LLM', 'Code Assistant', 'Image Generation')",
  "tags": ["relevant", "tags", "for", "article"],
  "tool_mentions": [
    {
      "tool": "Tool name as mentioned (e.g., 'ChatGPT Canvas', 'Claude Code', 'GitHub Copilot', 'Devin')",
      "context": "How the tool is mentioned",
      "sentiment": 0.8,
      "relevance": 0.9
    }
  ],
  "company_mentions": [
    {
      "company": "Company name",
      "context": "How the company is mentioned",
      "tools": ["tools owned by this company"]
    }
  ],
  "overall_sentiment": 0.7,
  "importance_score": 8,
  "key_insights": [
    "Major insight or trend from the article",
    "Another key finding"
  ],
  "ranking_impacts": {
    "likely_winners": ["Tools likely to gain in rankings"],
    "likely_losers": ["Tools likely to drop"],
    "emerging_tools": ["New or emerging tools mentioned"]
  }
}

CRITICAL REQUIREMENTS:
- "summary" field: ${SUMMARY_PROMPT_RULE}. This is the MAIN article content
- "rewritten_content" field: Approximately 800-1000 words - Optional extended archival version
- #122: ONLY story-relevant links that appear in the article text or the candidate list MUST go in the "Related Links:" block, in markdown format at the end of rewritten_content. NEVER include navigation, footer, subscription, "about us", or sister-site links, and NEVER invent a link from what you know about the publisher. Omit the block entirely if nothing qualifies — an empty block is correct, not a failure.
- Be concise but informative - no padding or filler content
- Write in a professional, journalistic style
- CRITICAL: Never truncate mid-sentence. Always complete your thoughts and end with proper conclusion
- Ensure the summary field is ${SUMMARY_PROMPT_RULE}
- Number ranges: "sentiment" and "overall_sentiment" are -1 to 1; "relevance" is 0 to 1 (how central to the article); "importance_score" is 0 to 10
- The output must be strict JSON: no comments, no trailing commas

COPYRIGHT COMPLIANCE (MANDATORY):
- Write ENTIRELY in your own words - NO verbatim copying from the source
- Paraphrase all factual information - do not lift sentences or phrases
- Focus on FACTS and DATA (not copyrightable) rather than the author's creative expression
- Add original analysis and AI industry context to make content transformative
- Attribute insights to the source publication (e.g., "According to TechCrunch...")

Return ONLY the JSON object above with actual data. No additional text or explanation.`;

    // #172: anthropic/claude-sonnet-4 was retired on OpenRouter; resolve the shared id.
    const modelName = getOpenRouterModel();

    try {
      let response: Response;
      try {
        response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
            Referer: process.env["NEXT_PUBLIC_BASE_URL"] || "http://localhost:3007",
          },
          body: JSON.stringify({
            model: modelName,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
            temperature: 0.2, // Lower temperature for more consistent, focused analysis
            max_tokens: ANALYSIS_MAX_TOKENS, // #172: 4000 truncated sonnet-5.5 replies; see the constant
            ...OPENROUTER_USAGE_REQUEST, // #325: ask for usage.cost
          }),
          signal: AbortSignal.timeout(120_000),
        });
      } catch (fetchError) {
        if (fetchError instanceof Error && fetchError.name === "TimeoutError") {
          throw new Error("OpenRouter request timed out after 120 seconds — skipping article");
        }
        throw fetchError;
      }

      if (!response.ok) {
        const errorText = await response.text();
        console.error("[AIAnalyzer] OpenRouter API error:", response.status, errorText);

        // Check for common error patterns
        if (response.status === 401 || response.status === 403) {
          // #367: typed, so the run's auth gate reads OpenRouter's status, not this text.
          throw new ProviderApiError(
            "openrouter",
            response.status,
            `OpenRouter authentication failed (${response.status}). Please check your API key.`
          );
        } else if (response.status === 429) {
          throw new Error("OpenRouter rate limit exceeded. Please try again later.");
        } else if (response.status === 402) {
          throw new Error("OpenRouter insufficient credits. Please add credits to your account.");
        }

        throw new Error(
          `OpenRouter API error (${response.status}): ${errorText.substring(0, 200)}`
        );
      }

      const responseText = await response.text();
      let data: any;

      try {
        data = JSON.parse(responseText);
      } catch (parseError) {
        console.error(
          "[AIAnalyzer] Failed to parse OpenRouter response:",
          responseText.substring(0, 500)
        );
        throw new Error("Invalid JSON response from OpenRouter API");
      }

      // #325: one ledger row per billed completion (a #180 retry is its own call). Never throws.
      await recordOpenRouterUsage({ operation: "article_analysis", model: modelName, body: data });

      // #172: log finish_reason/length/model and fail a max_tokens cut-off as truncation,
      // not as malformed JSON.
      const { content, diagnostics } = readCompletion(data, {
        label: "AIAnalyzer",
        model: modelName,
        maxTokens: ANALYSIS_MAX_TOKENS,
      });

      if (!content) {
        console.error("[AIAnalyzer] No content in OpenRouter response", diagnostics);
        throw new Error("No response content from AI");
      }

      // #172: tolerate a code fence or prose around the object; never repair a cut-off one.
      let parsed: any;
      try {
        parsed = extractJsonObject(content);
      } catch (parseError) {
        console.error("[AIAnalyzer] Failed to parse AI response as JSON", {
          ...diagnostics,
          error: parseError instanceof Error ? parseError.message : String(parseError),
        });
        throw parseError;
      }

      // Handle null fields - convert to undefined for Zod validation
      if (parsed && typeof parsed === "object") {
        if ("url" in parsed && parsed.url === null) {
          parsed.url = undefined;
        }
        if ("published_date" in parsed && parsed.published_date === null) {
          parsed.published_date = undefined;
        }
        if ("source" in parsed && parsed.source === null) {
          parsed.source = undefined;
        }
        if ("category" in parsed && parsed.category === null) {
          parsed.category = undefined;
        }
      }

      let result = AIAnalysisSchema.parse(parsed);
      // #179: log the word count; #180 validates and retries in analyzeContent.
      console.info("[AIAnalyzer] Summary word count", {
        words: countWords(result.summary),
        model: modelName,
      });

      // #187: map tool names through the tools catalogue; a miss or a failed read stays unmapped.
      const mapped = await mapToolMentionsToCatalogue(result.tool_mentions);
      result = { ...result, tool_mentions: mapped.mentions };
      const toolMapping = mapped.report;

      // #122: deterministic gate on the model's own Related Links block,
      // independent of prompt compliance (see sanitizeRelatedLinksBlock in
      // lib/article-content-links.ts). Verifies each link against exactly
      // what the model was shown — the same truncated content and candidate
      // href list used to build the prompt above — and drops anything that
      // was never actually offered to it, or that still looks like chrome.
      // Pre-existing, not changed here: for a manual "text"/"file" ingest
      // through the admin route, `metadata.links` is always `[]` (only the
      // "url" ingestion type populates it — see ContentExtractor.extractFromUrl
      // above), so this call leans entirely on `sourceContent` text matching
      // for those inputs.
      if (result.rewritten_content) {
        result = {
          ...result,
          rewritten_content: sanitizeRelatedLinksBlock(
            result.rewritten_content,
            content.substring(0, 15000),
            metadata?.links?.map((link) => link.href) ?? []
          ),
        };
      }

      return {
        ...result,
        model: modelName, // #172: report the id actually called, not a hardcoded label
        toolMapping, // #187: what the catalogue lookup did, for the run summary
      };
    } catch (error) {
      console.error("[AIAnalyzer] Analysis failed:", error);

      // Provide clear error messages for missing API key
      if (error instanceof Error) {
        if (error.message.includes("OPENROUTER_API_KEY is not configured")) {
          throw new Error(
            "AI analysis unavailable. Please configure OPENROUTER_API_KEY in environment variables."
          );
        }
      }

      throw new Error(
        `AI analysis failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        { cause: error } // #367: keep a provider status reachable
      );
    }
  }
}

/**
 * Rankings Calculator Service
 */
export class RankingsCalculator {
  /**
   * Calculate predicted ranking changes based on article analysis
   * @param analysis - AI analysis result containing tool mentions
   * @param allTools - ALL tools from database (for matching)
   * @param currentRankings - Current ranked tools from rankings snapshot (for rank lookup)
   */
  calculateRankingChanges(
    analysis: AIAnalysisResult,
    allTools: any[], // All tools for matching (54+)
    currentRankings?: any[] // Optional: ranked tools for rank info (5)
  ): DryRunResult["predictedChanges"] {
    const changes: DryRunResult["predictedChanges"] = [];

    console.log(`[RankingsCalculator] Processing ${analysis.tool_mentions.length} tool mentions`);
    console.log(`[RankingsCalculator] All tools available for matching: ${allTools.length}`);
    console.log(`[RankingsCalculator] Current rankings count: ${currentRankings?.length || 0}`);

    // Create a lookup map for ranked tools (to get their rank)
    const rankedToolsMap = new Map<string, any>();
    if (currentRankings && currentRankings.length > 0) {
      // Handle both database format (with data field) and direct array format
      let rankingData: any[];
      if (currentRankings[0].data) {
        rankingData = currentRankings[0].data as any[];
      } else {
        rankingData = currentRankings;
      }

      rankingData.forEach((tool: any) => {
        const toolName = tool.tool_name || tool.name;
        if (toolName) {
          rankedToolsMap.set(toolName, tool);
        }
      });
      console.log(`[RankingsCalculator] Built rank lookup map with ${rankedToolsMap.size} entries`);
    }

    // Process each tool mention
    for (const mention of analysis.tool_mentions) {
      // #187: the analyzer already mapped the name through the catalogue; an unmapped name is
      // searched as given (exact match only), never alias- or fuzzy-matched to another tool.
      const normalizedToolName = mention.tool;
      console.log(
        `[RankingsCalculator] Looking for tool: "${mention.tool}" -> normalized: "${normalizedToolName}"`
      );

      // Search in ALL tools (not just ranked ones)
      const currentTool = allTools.find((r: any) => {
        // Debug log to see what we're comparing
        if (mention.tool === "Claude Code" || mention.tool === "GitHub Copilot") {
          console.log(
            `[RankingsCalculator] Comparing: tool_name="${r.tool_name}" vs normalized="${normalizedToolName}" vs original="${mention.tool}"`
          );
        }
        const matches =
          r.tool_name === normalizedToolName ||
          r.tool_name === mention.tool ||
          r.name === normalizedToolName;
        if (matches) {
          console.log(`[RankingsCalculator] Found match: ${r.tool_name || r.name}`);
        }
        return matches;
      });

      if (currentTool) {
        // Check if this tool is in the rankings to get actual rank
        const rankedTool = rankedToolsMap.get(normalizedToolName) || rankedToolsMap.get(currentTool.tool_name);
        const currentRank = rankedTool ? (rankedTool.rank ?? rankedTool.position ?? 999) : 999;

        console.log(
          `[RankingsCalculator] Processing tool: ${normalizedToolName} with rank ${currentRank} ${rankedTool ? '(ranked)' : '(unranked)'}`
        );
        console.log(
          `[RankingsCalculator] Mention sentiment: ${mention.sentiment}, relevance: ${mention.relevance}`
        );

        // Calculate impact based on sentiment and relevance
        // Sentiment: -1 (very negative) to 1 (very positive)
        // Relevance: 0 (barely mentioned) to 1 (central to article)
        // Importance score: 0-10 (how significant the news is)

        // Start with base score change calculation
        // Higher relevance = more impact on score
        const basePoints = mention.relevance * 3; // 0-3 points based on relevance

        // Apply sentiment (positive increases, negative decreases)
        let scoreChangePoints = basePoints * mention.sentiment;

        // Scale by article importance (0-10 scale)
        // More important articles have bigger impact
        const importanceMultiplier = 0.5 + analysis.importance_score / 20; // 0.5-1.0 multiplier
        scoreChangePoints *= importanceMultiplier;

        // Additional factors based on context
        const contextLower = mention.context.toLowerCase();

        // Major positive events get significant boosts
        if (mention.sentiment > 0) {
          if (contextLower.includes("funding")) {
            // Check for funding amounts
            const fundingMatch = contextLower.match(/\$(\d+)([mb])/i);
            if (fundingMatch) {
              const amount = parseInt(fundingMatch[1] ?? "0", 10);
              const unit = fundingMatch[2]?.toLowerCase() ?? "m";
              const amountInMillions = unit === "b" ? amount * 1000 : amount;

              // Scale based on funding size
              if (amountInMillions >= 400) {
                scoreChangePoints += 4; // Major funding (400M+)
              } else if (amountInMillions >= 200) {
                scoreChangePoints += 3; // Large funding (200-400M)
              } else if (amountInMillions >= 100) {
                scoreChangePoints += 2; // Significant funding (100-200M)
              } else if (amountInMillions >= 50) {
                scoreChangePoints += 1.5; // Moderate funding (50-100M)
              } else {
                scoreChangePoints += 0.5; // Small funding
              }
            }
          }
          if (
            contextLower.includes("launch") ||
            contextLower.includes("release") ||
            contextLower.includes("announces")
          ) {
            // Product launch or major announcement
            scoreChangePoints += 2;
          }
          if (contextLower.includes("partnership") || contextLower.includes("acquisition")) {
            // Strategic partnership or acquisition
            scoreChangePoints += 1.5;
          }
          if (contextLower.includes("breakthrough") || contextLower.includes("revolutionary")) {
            // Major technological advancement
            scoreChangePoints += 2.5;
          }
        }

        // Major negative events get significant penalties
        if (mention.sentiment < 0) {
          if (
            contextLower.includes("breach") ||
            contextLower.includes("hack") ||
            contextLower.includes("vulnerability")
          ) {
            scoreChangePoints -= 3;
          }
          if (
            contextLower.includes("lawsuit") ||
            contextLower.includes("sued") ||
            contextLower.includes("litigation")
          ) {
            scoreChangePoints -= 2;
          }
          if (
            contextLower.includes("shutdown") ||
            contextLower.includes("discontinued") ||
            contextLower.includes("cancelled")
          ) {
            scoreChangePoints -= 5;
          }
          if (contextLower.includes("layoff") || contextLower.includes("downsizing")) {
            scoreChangePoints -= 1.5;
          }
        }

        // Ensure the score change is meaningful but not excessive
        // Cap at ±10 points for a single article mention
        scoreChangePoints = Math.max(-10, Math.min(10, scoreChangePoints));

        // Convert points to percentage change (our scores are 0-100)
        const scoreChange = scoreChangePoints / 100;

        // Current score is in decimal format (0-1) based on our data
        const currentScore = currentTool.score > 1 ? currentTool.score / 100 : currentTool.score;
        const newScore = Math.max(0, Math.min(1, currentScore + scoreChange));

        // Calculate the actual points change for display (on a 100-point scale)
        const displayScoreChange = scoreChangePoints;

        // Estimate rank change based on score change
        // Positive score change = better rank (lower number, so negative rank change)
        // Negative score change = worse rank (higher number, so positive rank change)
        let rankChange = 0;
        if (Math.abs(scoreChangePoints) >= 0.5) {
          // Estimate rank change based on score points
          // Roughly 1 rank position per 2 score points
          if (scoreChangePoints > 0) {
            // Positive score change improves rank (negative rank change)
            rankChange = -Math.max(1, Math.round(Math.abs(scoreChangePoints) / 2));
          } else {
            // Negative score change worsens rank (positive rank change)
            rankChange = Math.max(1, Math.round(Math.abs(scoreChangePoints) / 2));
          }
        }

        console.log(
          `[RankingsCalculator] Calculated impact: scoreChangePoints=${scoreChangePoints.toFixed(2)}, scoreChange=${scoreChange.toFixed(4)}, rankChange=${rankChange}`
        );

        // Extract tool ID - handle both flat and nested structures
        let toolId = currentTool.tool_id || currentTool.id;
        if (!toolId && currentTool.tool) {
          // Handle nested tool object structure
          toolId = currentTool.tool.id;
        }

        changes.push({
          toolId: toolId || `tool-${normalizedToolName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          toolName: normalizedToolName, // Use normalized name for consistency
          currentRank: currentRank,
          predictedRank: Math.max(1, currentRank + rankChange), // Add rank change (negative improves, positive worsens)
          rankChange: rankChange,
          currentScore: currentScore * 100, // Convert to percentage for display
          predictedScore: newScore * 100, // Convert to percentage for display
          scoreChange: displayScoreChange, // Use the points change for display
          metrics: {
            sentiment: { old: 0, new: mention.sentiment, change: mention.sentiment },
            relevance: { old: 0, new: mention.relevance, change: mention.relevance },
          },
        });
      } else {
        console.log(`[RankingsCalculator] Tool not found in all tools: ${normalizedToolName}`);
      }
    }

    return changes;
  }

  /**
   * Identify new tools and companies from analysis
   */
  identifyNewEntities(
    analysis: AIAnalysisResult & { toolMapping?: ToolMappingReport },
    existingTools: string[],
    existingCompanies: string[]
  ): {
    newTools: DryRunResult["newTools"];
    newCompanies: DryRunResult["newCompanies"];
  } {
    const newTools: DryRunResult["newTools"] = [];
    const newCompanies: DryRunResult["newCompanies"] = [];

    // Check for new tools
    for (const mention of analysis.tool_mentions) {
      // #187: the analyzer already mapped the name through the catalogue (see calculateRankingChanges).
      const normalizedToolName = mention.tool;
      // #187: a name the catalogue lookup left unmapped is counted and logged, never queued as a new
      // tool (ArticleDatabaseService would insert a pending_review row). Without a report we cannot
      // show the name mapped, so it is skipped too.
      if (!analysis.toolMapping || analysis.toolMapping.unmappedNames.includes(mention.tool)) continue;
      if (!existingTools.includes(normalizedToolName) && !existingTools.includes(mention.tool)) {
        // Determine category based on tool name or context
        const category = this.inferToolCategory(mention.tool, mention.context);

        newTools.push({
          name: mention.tool,
          category,
          // Try to match with company mentions
          companyId: undefined, // Would need to resolve this
        });
      }
    }

    // Check for new companies
    for (const mention of analysis.company_mentions) {
      if (!existingCompanies.includes(mention.company)) {
        newCompanies.push({
          name: mention.company,
          website: undefined, // Would need to extract or lookup
        });
      }
    }

    return { newTools, newCompanies };
  }

  /**
   * Infer tool category from name and context
   */
  private inferToolCategory(toolName: string, context: string): string {
    const categories = {
      "code-assistant": ["copilot", "codewhisperer", "tabnine", "kite"],
      llm: ["gpt", "claude", "gemini", "llama", "mistral"],
      "image-generation": ["dall-e", "midjourney", "stable diffusion", "imagen"],
      chat: ["chatgpt", "bard", "perplexity", "character.ai"],
      "autonomous-agent": ["devin", "cursor", "aider", "sweep"],
    };

    const lowerName = toolName.toLowerCase();
    const lowerContext = context.toLowerCase();

    for (const [category, keywords] of Object.entries(categories)) {
      if (keywords.some((kw) => lowerName.includes(kw) || lowerContext.includes(kw))) {
        return category;
      }
    }

    return "other";
  }
}

/**
 * Attaches the catalogue mapping report to an ingestion result, non-enumerably so it never
 * reaches a serialized response or a DB write (#187). The automated run reads it for its summary.
 */
function withToolMapping<T extends object>(result: T, report: ToolMappingReport | undefined): T {
  Object.defineProperty(result, "toolMapping", { value: report, enumerable: false, configurable: true });
  return result;
}

/**
 * Main Article Ingestion Service
 */
export class ArticleIngestionService {
  // Lazy-initialized backing fields (null until first use)
  private _contentExtractor: ContentExtractor | null = null;
  private _aiAnalyzer: AIAnalyzer | null = null;
  private _rankingsCalculator: RankingsCalculator | null = null;

  // Lazy getters - services are created on first use, not at import time
  /** #516: the page's own date, read before assessment; see ContentExtractor.probePageDate. */
  probePageDate(url: string): Promise<PageDateSignal> {
    return this.contentExtractor.probePageDate(url);
  }

  private get contentExtractor(): ContentExtractor {
    if (!this._contentExtractor) {
      this._contentExtractor = new ContentExtractor();
    }
    return this._contentExtractor;
  }

  private get aiAnalyzer(): AIAnalyzer {
    if (!this._aiAnalyzer) {
      this._aiAnalyzer = new AIAnalyzer();
    }
    return this._aiAnalyzer;
  }

  private get rankingsCalculator(): RankingsCalculator {
    if (!this._rankingsCalculator) {
      this._rankingsCalculator = new RankingsCalculator();
    }
    return this._rankingsCalculator;
  }

  // Empty constructor - no eager initialization
  constructor() {
    // Services are lazily initialized via getters when first accessed
  }

  /**
   * Get current system state (rankings, tools, companies) for analysis
   */
  private async getCurrentState(_isDryRun: boolean): Promise<{
    // Snapshot of ranked tools (tool-shaped objects, NOT raw `Ranking` DB rows).
    // Consumed by calculateRankingChanges, whose params are typed `any[]`.
    currentRankings: Array<Record<string, unknown>>;
    existingTools: string[];
    existingCompanies: string[];
  }> {
    try {
      console.log("[ArticleIngestionService] Loading current rankings data from database");

      // Try to load from database first
      const db = getDb();
      if (db) {
        try {
          // #185: every list's current board, never the combined one. A tool is ranked in at
          // most one list, and its rank here is its rank within that list.
          const listRows = await db.select().from(rankings).where(currentListBoardsWhere());

          if (listRows.length > 0) {
            const rankingsData = listBoardEntries(listRows) as any[];

            // Convert to expected format for RankingsCalculator (tool-shaped, not Ranking rows)
            const currentRankings: Array<Record<string, unknown>> = rankingsData.map((item) => ({
              id: item.tool_id,
              name: item.tool_name,
              slug: item.tool_slug,
              rank: item.rank,
              score: item.score,
              tier: item.tier,
              category: item.category,
              status: item.status,
              movement: item.movement,
              factorScores: item.factor_scores,
              list: item.list, // #185: the list `rank` is counted in
            }));

            const existingTools = rankingsData.map((item) => item.tool_name);

            // For now, we don't have company data in rankings, so return empty array
            const existingCompanies: string[] = [];

            console.log("[ArticleIngestionService] Loaded rankings from database", {
              rankingsCount: currentRankings.length,
              toolsCount: existingTools.length,
            });

            return {
              currentRankings,
              existingTools,
              existingCompanies,
            };
          }
        } catch (dbError) {
          // #185: fail closed. A failed list-board read is not "no rankings".
          console.error("[ArticleIngestionService] Database query failed:", dbError);
          throw dbError;
        }
        // #185: the database answered with no current list board: refuse instead of
        // predicting rank changes against an empty rank set.
        throw new NoCurrentListBoardsError("ArticleIngestionService");
      }

      // Fallback: return empty data if database is unavailable
      console.warn("[ArticleIngestionService] Database unavailable, returning empty rankings data");
      return {
        currentRankings: [],
        existingTools: [],
        existingCompanies: [],
      };
    } catch (error) {
      // #185: rethrown, not turned into an empty rank set.
      console.error("[ArticleIngestionService] Failed to load rankings:", error);
      throw error;
    }
  }

  /**
   * Process article ingestion (dry run or complete)
   */
  async ingestArticle(input: ArticleIngestionInput): Promise<DryRunResult | IngestedArticle> {
    console.log(`[ArticleIngestion] Starting ${input.dryRun ? "dry run" : "full ingestion"}`);

    try {
      // Step 1: Extract content
      let content: string = "";
      let sourceUrl: string | undefined;
      let extractedLinks: Array<{ href: string; text: string }> = [];
      let pageDate: PageDateSignal = null; // #536
      let readBlocks = () => textBlocks(content); // #595: called for a manual ingest only

      switch (input.type) {
        case "url":
          if (!input.input) {
            throw new Error("URL input is required for URL type");
          }
          sourceUrl = input.input;
          // #575: an automated (cron) candidate keeps the probe's 2 MB cap; a manual ingest gets the larger one.
          const automated = input.metadata?.isAutoIngested === true || input.metadata?.discoveredVia !== undefined;
          const urlResult = await this.contentExtractor.extractFromUrl(input.input, {
            maxBytes: automated ? PAGE_FETCH_MAX_BYTES : INSERT_PAGE_FETCH_MAX_BYTES,
          });
          content = urlResult.content;
          extractedLinks = urlResult.links;
          pageDate = urlResult.pageDate; // #536
          readBlocks = urlResult.blocks ?? (() => []); // #595: no blocks, no confirmed text date
          break;
        case "file":
          if (!input.mimeType || !input.fileName || !input.input) {
            throw new Error("File ingestion requires input, mimeType and fileName");
          }
          content = await this.contentExtractor.extractFromFile(
            input.input,
            input.mimeType,
            input.fileName
          );
          break;
        case "text":
          if (!input.input) {
            throw new Error("Text input is required for text type");
          }
          content = input.input;
          break;
      }

      // #521: guard the exact text analyzed here, not only inside the extractor.
      if (input.type === "url") assertArticleBody(content);

      // Step 2: Analyze content with AI
      const analysis = await this.aiAnalyzer.analyzeContent(content, {
        url: sourceUrl,
        fileName: input.fileName,
        author: input.metadata?.author,
        links: extractedLinks,
      });
      // #588: the LLM date counts only when the text it read states that day; else it is a placeholder.
      // #595: a manual ingest needs the page to state that day as its publication date, not an event's.
      const isManual = input.metadata?.discoveredVia === undefined;
      const blocks = isManual ? readBlocks() : [];
      const articleDateOnPage = isManual
        ? pageStatesPublicationDate(blocks, analysis.published_date)
        : pageStatesDate(content, analysis.published_date);
      if (isManual) pageDate = manualPageDate(blocks, pageDate);

      // Step 3: Get current state for comparison
      const { currentRankings, existingTools, existingCompanies } = await this.getCurrentState(
        input.dryRun
      );

      // Step 4: Calculate predicted changes (preview only).
      // The ranked snapshot from getCurrentState serves as both the matching universe
      // (allTools) and the rank-lookup source (currentRankings) for the preview.
      // For full ingestion, ArticleDatabaseService recomputes these against the
      // complete tools table (getAllTools, 54+) — see Step 5 below.
      const predictedChanges = this.rankingsCalculator.calculateRankingChanges(
        analysis,
        currentRankings,
        currentRankings
      );

      const { newTools, newCompanies } = this.rankingsCalculator.identifyNewEntities(
        analysis,
        existingTools,
        existingCompanies
      );

      // Step 5: Prepare result
      if (input.dryRun) {
        // Return dry run result
        const dryRunResult: DryRunResult = {
          article: {
            title: analysis.title,
            summary: analysis.summary,
            content: analysis.rewritten_content || `${content.substring(0, 750)}...`,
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
            // #595: resolved as the insert resolves it in ArticleDatabaseService
            publishedDate: previewPublishedDate({
              articleDate: analysis.published_date,
              articleDateOnPage,
              searchDate: input.metadata?.publishedDate,
              pageDate,
              discoveredVia: input.metadata?.discoveredVia,
              discoveredAt: input.metadata?.discoveredAt,
              windowDays: input.metadata?.windowDays,
            }),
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

        return withToolMapping(dryRunResult, analysis.toolMapping);
      } else {
        // Full ingestion: delegate to ArticleDatabaseService
        // This service handles all database operations, transactions, and error handling
        const { ArticleDatabaseService } = await import("./article-db-service");
        const dbService = new ArticleDatabaseService();

        // Convert the current analysis to preprocessed format that ArticleDatabaseService expects
        const preprocessedInput: ArticleIngestionInput = {
          type: "preprocessed",
          preprocessedData: {
            article: {
              title: analysis.title,
              summary: analysis.summary,
              content: analysis.rewritten_content || content,
              sourceUrl,
              source: analysis.source,
              tags: analysis.tags,
              category: analysis.category,
              importance_score: analysis.importance_score,
              overall_sentiment: analysis.overall_sentiment,
              tool_mentions: analysis.tool_mentions,
              toolMapping: analysis.toolMapping, // #187: lets identifyNewEntities skip unmapped names
              company_mentions: analysis.company_mentions,
              published_date: analysis.published_date,
              page_published_date: pageDate, // #536: read by the resolver in ArticleDatabaseService
              article_date_on_page: articleDateOnPage, // #588: read by the resolver in ArticleDatabaseService
            },
            // Intentionally omit predictedChanges/newTools/newCompanies here.
            // ArticleDatabaseService recomputes them against the FULL tools table
            // (getAllTools, 54+) and current rankings, which is the correct matching
            // universe. The preview-path values above only see the ranked snapshot
            // and would understate ranking impact (root of the long-standing rc=0).
          },
          dryRun: false,
          metadata: input.metadata,
        };

        // Let ArticleDatabaseService handle all database operations.
        // The returned article carries rankingChangesApplied (count of ranking
        // changes actually written to the tools table) so callers can record an
        // accurate metric; we pass it straight through.
        const savedArticle = await dbService.ingestArticle(preprocessedInput);

        // The stored what's-new summary is kept; only an admin regenerates it (#160).
        return withToolMapping(savedArticle as IngestedArticle, analysis.toolMapping);
      }
    } catch (error) {
      console.error("[ArticleIngestion] Error:", error);
      throw error;
    }
  }

  /**
   * Update existing article (text only, no recalculation)
   */
  async updateArticle(
    _articleId: string,
    _updates: Partial<Pick<Article, "title" | "summary" | "content" | "tags" | "category">>
  ): Promise<Article> {
    // TODO: Implement article update
    throw new Error("Article update not yet implemented");
  }

  /**
   * Recalculate rankings for an article
   */
  async recalculateArticleRankings(_articleId: string): Promise<void> {
    // TODO: Implement recalculation
    // This would re-analyze the article and update rankings
    throw new Error("Recalculation not yet implemented");
  }

  /**
   * Delete article and rollback its ranking changes
   */
  async deleteArticle(_articleId: string): Promise<void> {
    // TODO: Implement deletion with rollback
    // This would:
    // 1. Load the rankings snapshot
    // 2. Rollback all changes made by this article
    // 3. Mark the article as deleted
    // 4. Keep any tools/companies that were created
    throw new Error("Article deletion not yet implemented");
  }
}
