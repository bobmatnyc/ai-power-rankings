import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #521 — on 2026-12-01 two The New Stack URLs were published although their
 * body was a cookie-consent dialog. The quality gate scored the Tavily snippet;
 * the ingest step re-extracted the URL, got the consent wall, and the #477 body
 * guard passed it because cookie-table rows ("Used by Cloudflare to ...", vendor
 * names, durations) carry no marker word. The analyzer then wrote "article body
 * not captured" into the title and summary, and nothing checked that.
 * What: Pins the guard against a cookie-table wall (and a normal article that
 * mentions cookies once), the daily pipeline's refusal of that wall at the ingest
 * re-extraction (`extraction_failed`, nothing saved), and the analyzer's refusal
 * of a title or summary that says the body was unavailable, that the title was
 * inferred from the URL, that the content is a consent dialog, or that is blank
 * (`summary_rejected`, nothing saved, no retry).
 * Test: `npx vitest run tests/unit/degraded-article-guard-521.test.ts`. No network, no DB.
 */

const saveArticle = vi.hoisted(() => vi.fn(async () => ({ id: "article-521" })));
const jinaFetchArticle = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-521" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({ returning: async () => [{ id: "run-521", status: "running", ...data }] }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve([]),
          limit: () => Promise.resolve([{ status: "running" }]),
          then: (resolve: (value: unknown[]) => void) => resolve([]),
        }),
      }),
    }),
  }),
}));
vi.mock("../../lib/services/jina-reader.service", () => ({
  jinaReaderService: { isAvailable: () => true, fetchArticle: jinaFetchArticle },
}));
vi.mock("../../lib/services/article-db-service", () => ({
  ArticleDatabaseService: class {
    ingestArticle = saveArticle;
  },
}));

import { countWords, findDegradedOutput, SummaryRejectedError, validateSummary } from "../../lib/article-summary";
import { assertArticleBody } from "../../lib/services/article-body-guard";
import { AIAnalyzer, ArticleIngestionService } from "../../lib/services/article-ingestion.service";
import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";

// #521: modelled on the The New Stack consent wall as Jina returns it. Most rows
// carry no marker word: vendor attributions, cookie names, durations, purposes.
const NEW_STACK_COOKIE_WALL = `Customise Consent Preferences

We use cookies to help you navigate efficiently and perform certain functions.

## Necessary
Always Active
Necessary items are required to enable the basic features of this site, such as providing secure log-in.
__cf_bm
1 hour
Used by Cloudflare to distinguish between humans and bots for site security.
_cfuvid
session
Set by Cloudflare to support load balancing across its network.

## Functional
Functional items help perform certain functionalities like sharing the content of the website on social media platforms.
__hssrc
session
Used by HubSpot to determine whether the visitor has restarted the browser.
__hssc
30 minutes
Used by HubSpot to keep track of sessions and to decide whether to increment the session number and timestamps.
__hstc
6 months
Main tracking identifier for HubSpot, holding the domain, initial timestamp, last timestamp, current timestamp and session number.
lidc
1 day
Used by LinkedIn to facilitate data center selection.

## Analytics
_ga
1 year 1 month 4 days
Google Analytics sets this to calculate visitor, session and campaign data and to track site usage for the site's analytics report.
_ga_*
1 year 1 month 4 days
Stores and counts page views on behalf of Google Analytics.
_clck
1 year
Microsoft Clarity sets this to store the user ID and preferences unique to the site.
_clsk
1 day
Used by Microsoft Clarity to store and consolidate a user's pageviews into a single session recording.
CLID
1 year
Identifies the first-time Clarity visit of the user on any site that uses Clarity.

## Advertisement
bcookie
1 year
LinkedIn sets this to recognise browser IDs.
_gcl_au
3 months
Google Tag Manager sets this to experiment with advertisement efficiency of websites using their services.

Reject All
Save My Preferences
Accept All`;

// #521 (negative): a normal news article that mentions cookies once.
const ARTICLE_MENTIONING_COOKIES = `# Cursor ships background agents for enterprise teams

Cursor released version 3.2 of its AI code editor on Tuesday, adding background agents that run tasks in cloud sandboxes while a developer keeps working locally.

The company said the agents can open pull requests, run test suites and post summaries to Slack. Early customers include teams at Stripe and Shopify, which used the feature during a six-week private beta.

Pricing starts at $40 per seat per month for the business plan. Cursor said usage data stays in the customer's region and that the editor no longer sets tracking cookies in its web dashboard.

## What changes for developers

Background agents read the repository's existing rules file, so teams do not need new configuration. The release also adds a review mode that explains each proposed change before it is applied.

Analysts expect the launch to increase pressure on GitHub Copilot and Windsurf, which both announced similar agent features this quarter.`;

describe("assertArticleBody refuses a cookie-table consent wall (#521)", () => {
  it("rejects The New Stack wall whose rows carry no marker word", () => {
    expect(() => assertArticleBody(NEW_STACK_COOKIE_WALL)).toThrow(
      expect.objectContaining({ name: "ArticleBodyRejectedError", reason: "boilerplate_body" })
    );
  });

  it("passes a normal article that mentions cookies once", () => {
    expect(() => assertArticleBody(ARTICLE_MENTIONING_COOKIES)).not.toThrow();
  });
});

const CANDIDATE_URL = "https://thenewstack.io/spacex-cursor-grok-build";
// Long enough that no teaser expansion runs: the gate scores this snippet.
const SNIPPET =
  "SpaceX engineers adopted Cursor and xAI's Grok Build for flight-software work, according to a report on AI coding tools in production. ".repeat(
    4
  );

function analysisResult(title: string, summary: string, rewrittenContent = "Body.") {
  return {
    title,
    summary,
    rewritten_content: rewrittenContent,
    source: "The New Stack",
    published_date: "2026-12-01",
    category: "Code Assistant",
    tags: ["cursor"],
    tool_mentions: [],
    company_mentions: [],
    overall_sentiment: 0,
    importance_score: 2,
    key_insights: [],
    model: "test-model",
    toolMapping: { articleUnmapped: false, unmappedNames: [], catalogueError: null },
  };
}

/** A real AIAnalyzer whose one OpenRouter call answers `result`. */
function analyzerReturning(result: unknown): { analyzer: AIAnalyzer; requestAnalysis: ReturnType<typeof vi.fn> } {
  const analyzer = new AIAnalyzer();
  const requestAnalysis = vi.fn(async () => result);
  Object.defineProperty(analyzer, "requestAnalysis", { value: requestAnalysis });
  return { analyzer, requestAnalysis };
}

/** The daily pipeline over one candidate, with the real ArticleIngestionService. */
function pipeline(analyzer: unknown) {
  const ingestion = new ArticleIngestionService();
  Object.defineProperty(ingestion, "aiAnalyzer", { value: analyzer });
  Object.defineProperty(ingestion, "rankingsCalculator", {
    value: {
      calculateRankingChanges: () => [],
      identifyNewEntities: () => ({ newTools: [], newCompanies: [] }),
    },
  });
  // #516: the page-date check before assessment would fetch the candidate page; this test has no network.
  Object.defineProperty(ingestion, "probePageDate", { value: async () => "unavailable" });
  Object.defineProperty(ingestion, "getCurrentState", {
    value: async () => ({ currentRankings: [], existingTools: [], existingCompanies: [] }),
  });

  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = {
    isConfigured: () => true,
    searchAINews: vi.fn().mockResolvedValue([
      {
        title: "SpaceX, Cursor and Grok Build",
        url: CANDIDATE_URL,
        description: SNIPPET.substring(0, 200),
        source: "thenewstack.io",
        publishedDate: new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString(),
        content: SNIPPET,
        score: 0.9,
        discoveredVia: "window" as const,
      },
    ]),
  };
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  // The gate passes the snippet, as it did on 2026-12-01.
  internal._articleQualityService = {
    batchAssess: vi.fn(async (items: unknown[]) =>
      items.map(() => ({
        shouldIngest: true,
        qualityScore: 8,
        relevanceScore: 8,
        credibilityScore: 8,
        reasoning: "fixture",
        estimatedCost: 0,
      }))
    ),
  };
  internal._articleIngestionService = ingestion;
  return service;
}

const CLEAN_TITLE = "Cursor adds background agents for enterprise teams";
const CLEAN_SUMMARY =
  "Cursor released version 3.2 of its AI code editor this week, adding background agents that run " +
  "tasks in cloud sandboxes while developers keep working locally. The agents can open pull requests, " +
  "run test suites and post summaries to team chat, and early customers used them during a six-week " +
  "private beta. Business pricing starts at forty dollars per seat each month. The launch raises " +
  "pressure on GitHub Copilot and Windsurf, which announced comparable agent features this quarter, " +
  "and it signals that autonomous coding agents are moving from experiments into paid enterprise plans.";
// #521 (negative): real news about consent banners must still publish.
const CONSENT_NEWS_SUMMARY =
  "France's data regulator fined an advertising network forty million euros for setting tracking " +
  "cookies before visitors accepted its consent banner. The ruling orders the company to redesign the " +
  "banner within three months and applies across the European Union. The network said it will appeal. " +
  "For AI tool vendors that run web dashboards, the decision is a reminder that consent dialogs must " +
  "block analytics scripts until a user agrees, and regulators are now auditing developer platforms " +
  "as closely as consumer sites when they review cookie practices across the region.";
const NOT_CAPTURED_SUMMARY =
  "The article body for this The New Stack piece was not captured, so the extracted page offered no " +
  "details about the announcement. Based on the URL, the story appears to cover SpaceX, Cursor and " +
  "Grok Build, but no facts about timing, pricing or the effect on AI coding tools could be confirmed " +
  "from the available text. Readers should consult the original publication for the full report, " +
  "since this summary relies on the address and page title alone without any supporting article " +
  "content from the publisher.";
const CONSENT_DIALOG_SUMMARY =
  "The provided content consists only of a cookie consent dialog from The New Stack, listing vendors " +
  "such as Cloudflare, HubSpot, Google, LinkedIn and Microsoft Clarity with their purposes and " +
  "retention periods. No article text about Amazon Web Services or its Ergo model is present, so the " +
  "announcement, its features and its relevance to AI coding assistants cannot be described. The " +
  "original page should be consulted directly, because the preferences panel was the only material " +
  "returned by the extraction step for this address.";

describe("fixtures pass the form checks, so a rejection is the #521 check", () => {
  it.each([CLEAN_SUMMARY, CONSENT_NEWS_SUMMARY, NOT_CAPTURED_SUMMARY, CONSENT_DIALOG_SUMMARY])(
    "summary of %#",
    (summary) => {
      expect(validateSummary(summary), `${countWords(summary)} words`).toEqual([]);
    }
  );
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("AIAnalyzer refuses a degraded title or summary (#521)", () => {
  it.each([
    ["incident title c66a6ac0", "SpaceX, Cursor and Grok Build (Article Body Not Captured; Title Inferred from URL)", CLEAN_SUMMARY],
    ["incident title 12888cdb", "Unavailable: Article Body Not Captured — URL Suggests a New Stack Piece on an AWS Ergo Model", CLEAN_SUMMARY],
    ["#477 title", "Claude Code adds hooks (article body unavailable)", CLEAN_SUMMARY],
    ["not-captured summary", CLEAN_TITLE, NOT_CAPTURED_SUMMARY],
    ["consent-dialog summary", CLEAN_TITLE, CONSENT_DIALOG_SUMMARY],
    // #521 error arm: a blank or missing title is not an article title.
    ["blank title", "   ", CLEAN_SUMMARY],
    ["missing title", undefined, CLEAN_SUMMARY],
  ])("rejects %s without a retry", async (_label, title, summary) => {
    const { analyzer, requestAnalysis } = analyzerReturning(
      analysisResult(title as string, summary)
    );

    await expect(analyzer.analyzeContent("body", { url: CANDIDATE_URL })).rejects.toBeInstanceOf(
      SummaryRejectedError
    );
    expect(requestAnalysis).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an AI tools article", CLEAN_TITLE, CLEAN_SUMMARY],
    ["news about cookie consent banners", "EU regulator fines ad network over cookie consent banner", CONSENT_NEWS_SUMMARY],
  ])("passes %s", async (_label, title, summary) => {
    const { analyzer } = analyzerReturning(analysisResult(title, summary));

    await expect(analyzer.analyzeContent("body", { url: CANDIDATE_URL })).resolves.toMatchObject({
      title,
    });
  });
});

describe("daily pipeline never publishes a degraded article (#521)", () => {
  it("records extraction_failed when the ingest re-extraction returns the cookie-table wall", async () => {
    jinaFetchArticle.mockResolvedValue({ content: NEW_STACK_COOKIE_WALL, metadata: {} });
    const { analyzer, requestAnalysis } = analyzerReturning(analysisResult(CLEAN_TITLE, CLEAN_SUMMARY));

    const result = await pipeline(analyzer).runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === CANDIDATE_URL);
    expect(outcome?.outcome).toBe("extraction_failed");
    expect(outcome?.reason).toMatch(/boilerplate_body/);
    expect(requestAnalysis).not.toHaveBeenCalled();
    expect(saveArticle).not.toHaveBeenCalled();
    expect(result.articlesIngested).toBe(0);
  });

  it("records summary_rejected when the analysis says the body was not captured", async () => {
    jinaFetchArticle.mockResolvedValue({ content: ARTICLE_MENTIONING_COOKIES, metadata: {} });
    const { analyzer } = analyzerReturning(
      analysisResult(
        "SpaceX, Cursor and Grok Build (Article Body Not Captured; Title Inferred from URL)",
        NOT_CAPTURED_SUMMARY
      )
    );

    const result = await pipeline(analyzer).runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === CANDIDATE_URL);
    expect(outcome?.outcome).toBe("summary_rejected");
    expect(outcome?.reason).toMatch(/degraded_output/);
    expect(saveArticle).not.toHaveBeenCalled();
    expect(result.articlesIngested).toBe(0);
  });

  it("still publishes a real article that mentions cookies once", async () => {
    jinaFetchArticle.mockResolvedValue({ content: ARTICLE_MENTIONING_COOKIES, metadata: {} });
    const { analyzer } = analyzerReturning(analysisResult(CLEAN_TITLE, CLEAN_SUMMARY));

    const result = await pipeline(analyzer).runDailyDiscovery({ days: 14 });

    expect(result.candidateOutcomes.find((o) => o.url === CANDIDATE_URL)?.outcome).toBe("ingested");
    expect(saveArticle).toHaveBeenCalledTimes(1);
  });
});

// #521 (AC1): the CookieYes "Customise Consent Preferences" panel The New Stack
// served on 2026-12-01, as Jina renders its per-cookie <li> fields: one line per
// field, the label inline with its value. Only the "Cookie <name>" lines and the
// panel chrome carry a marker word; the Duration and Description rows do not.
// The #522 guard read "Duration 1 hour" as neither a table row nor a marker, so
// the kept text cleared 100 chars and fewer than 5 rows were counted.
const NEW_STACK_LABELLED_COOKIE_WALL = `Customise Consent Preferences

We use cookies to help you navigate efficiently and perform certain functions.

Necessary

Always Active

*   Cookie __cf_bm
*   Duration 1 hour
*   Description Distinguishes between humans and bots to protect the site against malicious traffic.
*   Cookie _cfuvid
*   Duration session
*   Description Supports load balancing across the network edge.
*   Cookie wordpress_test_cookie
*   Duration session
*   Description Checks whether the browser accepts this type of storage.

Functional

*   Cookie __hssrc
*   Duration session
*   Description Determines whether the visitor has restarted the browser.
*   Cookie __hssc
*   Duration 30 minutes
*   Description Keeps track of sessions and decides whether to increment the session number.
*   Cookie lidc
*   Duration 1 day
*   Description Facilitates data center selection for the professional network.

Analytics

*   Cookie _ga
*   Duration 1 year 1 month 4 days
*   Description Calculates visitor, session and campaign data and tracks site usage for the analytics report.
*   Cookie _ga_*
*   Duration 1 year 1 month 4 days
*   Description Stores and counts page views.
*   Cookie _clck
*   Duration 1 year
*   Description Stores the user ID and preferences unique to the site.
*   Cookie _clsk
*   Duration 1 day
*   Description Consolidates a user's pageviews into a single session recording.

Advertisement

*   Cookie bcookie
*   Duration 1 year
*   Description Recognises browser IDs from share buttons and ad tags.
*   Cookie _gcl_au
*   Duration 3 months
*   Description Experiments with advertisement efficiency of websites using their services.

Reject All

Save My Preferences

Accept All`;

describe("assertArticleBody refuses the labelled cookie-field wall (#521 AC1)", () => {
  it("rejects the CookieYes layout whose Duration and Description rows carry no marker word", () => {
    expect(() => assertArticleBody(NEW_STACK_LABELLED_COOKIE_WALL)).toThrow(
      expect.objectContaining({ name: "ArticleBodyRejectedError", reason: "boilerplate_body" })
    );
  });

  it("still passes an article that lists a programme duration and mentions cookies once", () => {
    const article = `${ARTICLE_MENTIONING_COOKIES}

*   Duration 12 months for the enterprise pilot
*   Description The pilot covers background agents and the review mode.`;
    expect(() => assertArticleBody(article)).not.toThrow();
  });

  it("records extraction_failed in the daily pipeline, analyses nothing and saves nothing", async () => {
    jinaFetchArticle.mockResolvedValue({ content: NEW_STACK_LABELLED_COOKIE_WALL, metadata: {} });
    const { analyzer, requestAnalysis } = analyzerReturning(analysisResult(CLEAN_TITLE, CLEAN_SUMMARY));

    const result = await pipeline(analyzer).runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === CANDIDATE_URL);
    expect(outcome?.outcome).toBe("extraction_failed");
    expect(outcome?.reason).toMatch(/boilerplate_body/);
    expect(requestAnalysis).not.toHaveBeenCalled();
    expect(saveArticle).not.toHaveBeenCalled();
    expect(result.articlesIngested).toBe(0);
  });
});

describe("the ingest step guards the exact text it analyzes (#521 AC2)", () => {
  it("refuses a wall the extractor handed back unguarded, before analysis", async () => {
    const ingestion = new ArticleIngestionService();
    const analyzeContent = vi.fn();
    Object.defineProperty(ingestion, "aiAnalyzer", { value: { analyzeContent } });
    // An extractor that skips the #477 guard: the ingest step must not rely on it.
    Object.defineProperty(ingestion, "contentExtractor", {
      value: {
        extractFromUrl: async () => ({ content: NEW_STACK_COOKIE_WALL, links: [], pageDate: null }),
      },
    });

    await expect(
      ingestion.ingestArticle({ type: "url", input: CANDIDATE_URL, dryRun: true })
    ).rejects.toMatchObject({ name: "ArticleBodyRejectedError", reason: "boilerplate_body" });
    expect(analyzeContent).not.toHaveBeenCalled();
    expect(saveArticle).not.toHaveBeenCalled();
  });
});

describe("degraded-output check catches the other ways an analyzer says it saw no body (#521 AC3)", () => {
  it.each([
    ["parenthesised bare 'body' title", "SpaceX Adopts Cursor and Grok Build (Body Not Captured)", CLEAN_SUMMARY],
    ["negated-subject title", "No Article Text Available: AWS Ergo Model on The New Stack", CLEAN_SUMMARY],
    [
      "unable-to summary",
      CLEAN_TITLE,
      CLEAN_SUMMARY.replace("Cursor released", "The analysis was unable to retrieve the article content. Cursor released"),
    ],
    ["empty-body summary", CLEAN_TITLE, CLEAN_SUMMARY.replace("Cursor released", "The article body was empty. Cursor released")],
  ])("rejects %s without a retry", async (_label, title, summary) => {
    const { analyzer, requestAnalysis } = analyzerReturning(analysisResult(title, summary));

    await expect(analyzer.analyzeContent("body", { url: CANDIDATE_URL })).rejects.toMatchObject({
      name: "SummaryRejectedError",
      reason: expect.stringMatching(/degraded_output/),
    });
    expect(requestAnalysis).toHaveBeenCalledTimes(1);
  });

  it.each([
    "The standards body was not available for comment on the release.",
    "Users were unable to access the dashboard for two hours on Tuesday.",
    "No content moderation tools were provided at launch.",
  ])("passes ordinary news text: %s", (text) => {
    expect(findDegradedOutput(CLEAN_TITLE, text)).toEqual([]);
  });
});

// #521 (review): labelled-row bodies that are not consent walls must keep main's verdict.
const LABEL_LED_PROSE = [
  "Vendor lock-in is now the top concern for enterprise buyers of AI coding tools, a new survey found.",
  "Provider pricing changes announced Tuesday will raise API costs for teams that run agents around the clock.",
  "Purpose built chips from the startup will ship to cloud customers in the first quarter of next year.",
];

describe("labelled rows outside a consent wall keep the substantive-length verdict (#521 review)", () => {
  it.each([
    ["(a) three label-led prose lines", LABEL_LED_PROSE.join("\n")],
    ["(b) the same prose as one paragraph", LABEL_LED_PROSE.join(" ")],
    [
      "(c) release notes with labelled fields",
      "Release 4.2 notes\nDescription: adds background agents\nPurpose: faster reviews\nProvider: Acme AI Labs",
    ],
    [
      "(d) a two-line press release led by labels",
      "Description: Acme AI Labs ships a coding agent for regulated banks and insurers today.\nProvider: Acme AI Labs, a London startup backed by two venture firms.",
    ],
  ])("passes %s", (_label, body) => {
    expect(() => assertArticleBody(body)).not.toThrow();
  });
});

// #521 (delta review): Description sentences must not count as prose on a consent
// page, or a few lines of real prose let the labelled wall through.
const EXTRA_PROSE = [
  "Read more below.",
  "Cloudflare says the change ships next week.",
  "Copyright 2026 The New Stack, all rights reserved by the publisher.",
];

describe("the labelled wall stays rejected with prose lines added (#521 delta review)", () => {
  it.each([2, 3])("rejects the wall plus %i prose lines", (count) => {
    const body = `${NEW_STACK_LABELLED_COOKIE_WALL}\n\n${EXTRA_PROSE.slice(0, count).join("\n")}`;
    expect(() => assertArticleBody(body)).toThrow(
      expect.objectContaining({ name: "ArticleBodyRejectedError", reason: "boilerplate_body" })
    );
  });

  it.each([2, 3])("records extraction_failed for the wall plus %i prose lines", async (count) => {
    const body = `${NEW_STACK_LABELLED_COOKIE_WALL}\n\n${EXTRA_PROSE.slice(0, count).join("\n")}`;
    jinaFetchArticle.mockResolvedValue({ content: body, metadata: {} });
    const { analyzer, requestAnalysis } = analyzerReturning(analysisResult(CLEAN_TITLE, CLEAN_SUMMARY));

    const result = await pipeline(analyzer).runDailyDiscovery({ days: 14 });

    expect(result.candidateOutcomes.find((o) => o.url === CANDIDATE_URL)?.outcome).toBe("extraction_failed");
    expect(requestAnalysis).not.toHaveBeenCalled();
    expect(saveArticle).not.toHaveBeenCalled();
  });

  it("passes a no-marker changelog of labelled fields", () => {
    const changelog = [
      "Platform changelog: managed agent runtime",
      "Duration: 2 weeks",
      "Provider: AWS",
      "Purpose: run long coding tasks in isolated sandboxes for enterprise teams.",
      "Vendor: Amazon Web Services and its Bedrock partners.",
      "Expires: the preview ends on 31 January.",
      "Description: agents keep state between sessions and post results to the pull request.",
    ].join("\n");
    expect(() => assertArticleBody(changelog)).not.toThrow();
  });
});

// #575: run b8cc3de5 published article c846c5d1 (InfoQ, storybook-11-agent-skills). Its title and
// summary said the source had no body, yet it passed every #521 pattern.
const INFOQ_BODYLESS_TITLE = "Storybook 11 and Agent Skills: InfoQ Report (Article Body Not Supplied)";
const INFOQ_BODYLESS_SUMMARY =
  "The supplied text from InfoQ contains only site navigation, newsletter prompts and featured-content " +
  "teasers, with no body copy about the Storybook 11 release or its agent skills feature. Without the " +
  "article itself, the version's changes, its integration with AI coding assistants and any timeline " +
  "for availability cannot be confirmed from this material. Readers should consult the original InfoQ " +
  "report for the details, because the page returned for this address held listings of other stories " +
  "and subscription offers rather than the news item that the headline promised to its audience.";

describe("a summary or title reporting no article body is rejected before insert (#575)", () => {
  it("the fixture passes the form checks, so a rejection is the degraded-output check", () => {
    expect(validateSummary(INFOQ_BODYLESS_SUMMARY), `${countWords(INFOQ_BODYLESS_SUMMARY)} words`).toEqual([]);
  });

  it.each([
    ["the c846c5d1 title", INFOQ_BODYLESS_TITLE, CLEAN_SUMMARY, "title: body_unavailable"],
    ["the c846c5d1 summary", CLEAN_TITLE, INFOQ_BODYLESS_SUMMARY, "summary: page_chrome_only"],
    ["'no body copy'", CLEAN_TITLE, CLEAN_SUMMARY.replace("Cursor released", "There was no body copy. Cursor released"), "summary: body_not_retrieved"],
    ["'(Body Not Supplied)'", "Agent Skills Ship (Body Not Supplied)", CLEAN_SUMMARY, "title: body_not_retrieved"],
    ["a cookie consent wall", CLEAN_TITLE, CLEAN_SUMMARY.replace("Cursor released", "The supplied text is only a cookie consent wall. Cursor released"), "summary: consent_dialog"],
  ])("rejects %s without a retry, naming the reason", async (_label, title, summary, code) => {
    const { analyzer, requestAnalysis } = analyzerReturning(analysisResult(title, summary));

    await expect(analyzer.analyzeContent("body", { url: CANDIDATE_URL })).rejects.toMatchObject({
      name: "SummaryRejectedError",
      reason: expect.stringContaining(`degraded_output (${code})`),
    });
    expect(requestAnalysis).toHaveBeenCalledTimes(1);
  });

  // #575 review: whole pricing and editor-release articles publish; only a body-less one is refused.
  it.each([
    [
      "a pricing article",
      "Anthropic changes Claude Code pricing for teams",
      CLEAN_SUMMARY.replace("Cursor released", "The pricing page now shows only the subscription tiers for teams. Cursor released"),
    ],
    [
      "an editor release",
      "Zed 1.4 ships with agent panel and faster menus",
      CLEAN_SUMMARY.replace("Cursor released", "Zed's text editor includes only minor menu tweaks beyond the agent panel. Cursor released"),
    ],
  ])("passes %s through the analyzer", async (_label, title, summary) => {
    const { analyzer } = analyzerReturning(analysisResult(title, summary));
    await expect(analyzer.analyzeContent("body", { url: CANDIDATE_URL })).resolves.toMatchObject({ title });
  });

  it("records summary_rejected in the daily pipeline and saves nothing", async () => {
    jinaFetchArticle.mockResolvedValue({ content: ARTICLE_MENTIONING_COOKIES, metadata: {} });
    const { analyzer } = analyzerReturning(analysisResult(INFOQ_BODYLESS_TITLE, INFOQ_BODYLESS_SUMMARY));

    const result = await pipeline(analyzer).runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === CANDIDATE_URL);
    expect(outcome?.outcome).toBe("summary_rejected");
    expect(outcome?.reason).toMatch(/degraded_output \(title: body_unavailable\)/);
    expect(outcome?.reason).toMatch(/degraded_output \(summary: /); // the recorded reason is cut short
    expect(saveArticle).not.toHaveBeenCalled();
    expect(result.articlesIngested).toBe(0);
  });

  it.each([
    "The release contains only minor fixes to keyboard navigation in the editor.",
    "The new plan includes only a newsletter integration for marketing teams.",
    "Storybook 11 was supplied to beta testers last month, the team said.",
    // #575 review: pricing and editor-release news the first pattern rejected.
    "The pricing page now shows only the subscription tiers for Claude Code.",
    "Zed's text editor includes only minor menu tweaks in this release.",
    "The new content model is mostly aimed at subscription users.",
  ])("passes ordinary news text: %s", (text) => {
    expect(findDegradedOutput(CLEAN_TITLE, text)).toEqual([]);
  });
});

describe("the rewritten body is checked as well (#575 review)", () => {
  it.each([
    ["a chrome-only body", "The supplied text from InfoQ contains only site navigation and newsletter prompts.", "content: page_chrome_only"],
    ["a body saying the article was not supplied", "The article body was not supplied, so details are limited.", "content: body_unavailable"],
    ["a consent-wall body", "The extracted page is only a cookie consent wall listing vendors.", "content: consent_dialog"],
  ])("rejects %s under a clean title and summary, without a retry", async (_label, body, code) => {
    const { analyzer, requestAnalysis } = analyzerReturning(analysisResult(CLEAN_TITLE, CLEAN_SUMMARY, body));

    await expect(analyzer.analyzeContent("body", { url: CANDIDATE_URL })).rejects.toMatchObject({
      name: "SummaryRejectedError",
      reason: expect.stringContaining(`degraded_output (${code})`),
    });
    expect(requestAnalysis).toHaveBeenCalledTimes(1);
  });

  it("records summary_rejected in the daily pipeline and saves nothing", async () => {
    jinaFetchArticle.mockResolvedValue({ content: ARTICLE_MENTIONING_COOKIES, metadata: {} });
    const { analyzer } = analyzerReturning(
      analysisResult(CLEAN_TITLE, CLEAN_SUMMARY, "The supplied text contains only site navigation and teasers.")
    );

    const result = await pipeline(analyzer).runDailyDiscovery({ days: 14 });

    const outcome = result.candidateOutcomes.find((o) => o.url === CANDIDATE_URL);
    expect(outcome?.outcome).toBe("summary_rejected");
    expect(outcome?.reason).toMatch(/degraded_output \(content: page_chrome_only\)/);
    expect(saveArticle).not.toHaveBeenCalled();
  });

  // #586: whole articles about scraping and consent tools. Each paragraph matched a title and
  // summary pattern, and the body check used those patterns, so the article was dropped.
  const SCRAPING_TOOLS_ARTICLE = [
    "Firecrawl 2.0 changes how AI agents read the web. The scraped content is mostly boilerplate, " +
      "so Firecrawl strips it before passing pages to the model.",
    "Without JavaScript rendering, the extracted text contains only navigation menus and footer links, " +
      "which is why the team added a headless browser mode.",
    "Crawl4AI falls back to page metadata when the full text is not available behind a paywall.",
    "Jina Reader now reports the 3% of pages where it is unable to retrieve the article text.",
  ].join("\n\n");
  const CONSENT_PRODUCT_ARTICLE = [
    "Cookiebot ships an AI assistant that writes consent banners for developers.",
    "On first load the page shows a cookie consent banner only to EU visitors, and the banner text is " +
      "drafted by the model from the site's tracker list.",
    "Usercentrics says the consent content is now a cookie consent dialog with one button per vendor.",
  ].join("\n\n");

  it.each([
    ["an article about scraping tools", "Firecrawl 2.0 adds a headless browser mode", SCRAPING_TOOLS_ARTICLE],
    ["an article about a consent product", "Cookiebot adds an AI consent-banner writer", CONSENT_PRODUCT_ARTICLE],
  ])("publishes %s (#586)", async (_label, title, body) => {
    expect(findDegradedOutput(title, CLEAN_SUMMARY, body)).toEqual([]);
    const { analyzer } = analyzerReturning(analysisResult(title, CLEAN_SUMMARY, body));
    await expect(analyzer.analyzeContent("body", { url: CANDIDATE_URL })).resolves.toMatchObject({ title });
  });

  it("passes a clean body, and an analysis with no rewritten body", async () => {
    expect(findDegradedOutput(CLEAN_TITLE, CLEAN_SUMMARY, CONSENT_NEWS_SUMMARY)).toEqual([]);
    expect(findDegradedOutput(CLEAN_TITLE, CLEAN_SUMMARY, undefined)).toEqual([]);
  });
});
