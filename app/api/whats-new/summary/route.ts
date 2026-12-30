/**
 * API Route: What's New Monthly Summary
 * GET: Read a stored summary (public; never generates)
 * Regeneration runs from /api/cron/monthly-summary and scripts/generate-state-of-ai.ts.
 */

import { type NextRequest, NextResponse } from "next/server";
import { cachedJsonResponse, WHATS_NEW_SUMMARY_CACHE } from "@/lib/api-cache";
import {
  WhatsNewSummaryService,
  getStoredSummaryVersion,
} from "@/lib/services/whats-new-summary.service";
import { loggers } from "@/lib/logger";

// Runtime configuration for Vercel
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// #160: a 16k-token regeneration can outlast 60 s; matches /api/cron/monthly-summary.
export const maxDuration = 300;

/**
 * GET /api/whats-new/summary
 *
 * Why: This route is public, and generating a summary spends LLM credits, so
 * an anonymous request must never start generation. Generation happens only
 * through the CRON_SECRET-gated 1st-of-month cron (`/api/cron/monthly-summary`),
 * which writes the closed month (#182), and `scripts/generate-state-of-ai.ts`;
 * the admin POST was removed with the site admin (ar-Tfi).
 * What: Returns the stored summary for `?period=YYYY-MM`, or 404 when none is
 * stored. Without a period it returns the current month's stored summary,
 * else the most recent stored one, else 404. #182: the current month has no
 * report until it closes, so the fallback serves the latest closed month.
 * #182: `&version=N` with a period returns
 * that stored version (0 = the pre-merge row), so regenerating keeps every
 * earlier version reachable; a malformed version is 400.
 * Test: `tests/unit/auth-hardening.test.ts`, `tests/unit/monthly-report-182.test.ts`.
 */
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const period = searchParams.get("period") || undefined; // YYYY-MM format
    const versionParam = searchParams.get("version");

    loggers.api.info("Fetching monthly summary", { period: period || "current" });

    // #182: an exact version needs an exact period.
    if (versionParam !== null && (!period || !/^\d+$/.test(versionParam))) {
      return NextResponse.json(
        { error: "Bad request", message: "version needs a period and a whole number.", summary: null },
        { status: 400 }
      );
    }

    const summaryService = new WhatsNewSummaryService();

    const stored =
      versionParam !== null && period
        ? await getStoredSummaryVersion(period, Number(versionParam))
        : ((await summaryService.getCachedSummary(period)) ??
          (period ? null : await summaryService.getLatestSummary()));

    if (!stored) {
      loggers.api.info("No stored summary found", { period: period || "current" });
      return NextResponse.json(
        { error: "Not found", message: "No summary is available for this period.", summary: null },
        { status: 404 }
      );
    }

    return cachedJsonResponse(
      {
        summary: {
          period: stored.period,
          version: stored.version,
          content: stored.content,
          generatedAt: stored.generatedAt,
          metadata: stored.metadata,
        },
        isNew: false,
        generationTimeMs: 0,
        _timestamp: new Date().toISOString(),
        _cached: true,
      },
      `/api/whats-new/summary?period=${period || "current"}${versionParam !== null ? `&version=${versionParam}` : ""}`,
      200, // HTTP status code
      WHATS_NEW_SUMMARY_CACHE // #573: 5 minutes, shared with the semantic get_summary
    );
  } catch (error) {
    loggers.api.error("Monthly summary API error", {
      error: error instanceof Error ? error.message : "Unknown error",
      stack: error instanceof Error ? error.stack : undefined,
    });

    if (error instanceof Error && error.message.includes("Database connection")) {
      return NextResponse.json(
        {
          error: "Database unavailable",
          message: "The database service is currently unavailable. Please try again later.",
        },
        { status: 503 }
      );
    }

    return NextResponse.json(
      {
        error: "Internal server error",
        message: "An error occurred while reading the summary. Please try again later.",
      },
      { status: 500 }
    );
  }
}
