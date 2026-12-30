/**
 * Pre-LLM candidate prefilter (#537).
 *
 * Why: the 2026-12-06/07/08 daily runs added 0 articles. The recency pass
 * filled with off-topic AI business news, and index or archive pages from the
 * window passes reached the LLM scorer.
 * What: replays every 12-05 and 12-08 recency title and the index pages of
 * both runs (`tests/fixtures/discovery-prefilter-537.json`, titles and hosts
 * only) through the pure rules, checks that tracked-tool news is not dropped,
 * then drives the daily pipeline (fetch and DB faked) to check each drop is
 * recorded in candidate_outcomes with its own reason, never reaches the scorer,
 * and is counted per pass in the Run summary; a URL a window pass also
 * returned is never dropped as off-topic.
 * Test: `npx vitest run tests/unit/candidate-prefilter-537.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "../fixtures/discovery-prefilter-537.json";

const NOW = new Date("2026-12-08T06:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

const state = vi.hoisted(() => ({ setPayloads: [] as Record<string, unknown>[] }));

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    execute: async () => ({ rows: [{ id: "run-537" }] }),
    update: () => ({
      set: (data: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            state.setPayloads.push(data);
            return [{ id: "run-537", status: "running", ...data }];
          },
        }),
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          const rows = (): unknown[] => {
            if (fields && "name" in fields) return [{ name: "Claude Code" }, { name: "Cursor" }];
            return [];
          };
          return {
            orderBy: () => Promise.resolve(rows()),
            limit: () => Promise.resolve([{ status: "running" }]),
            then: (resolve: (value: unknown[]) => void) => resolve(rows()),
          };
        },
      }),
    }),
  }),
}));

import { AutomatedIngestionService } from "../../lib/services/automated-ingestion.service";
import {
  TavilySearchService,
  dedupeSearchResultsPreferRecency,
  type TavilySearchResult,
} from "../../lib/services/tavily-search.service";
import { VENDOR_RELEASE_QUERY, FALLBACK_TOOL_NAMES } from "../../lib/services/discovery-queries";
import { RUN_SUMMARY_MSG } from "../../lib/services/ingestion-run-summary";
import { loggers } from "../../lib/logger";
import {
  buildCodingScopeMatcher,
  indexPageRule,
  prefilterCandidates,
} from "../../lib/services/candidate-prefilter";

/** Tracked names as production loads them; includes common-word names on purpose. */
const TOOL_NAMES = [...FALLBACK_TOOL_NAMES, "Continue", "Factory", "Lovable", "Warp", "Tabnine", "Anysphere"];

type RecencyRow = { title: string; domain: string; expected: string };
const RECENCY_1208: RecencyRow[] = fixture.recency["2026-12-08"];
const RECENCY_1205: RecencyRow[] = fixture.recency["2026-12-05"];
const titleOf = (rows: RecencyRow[], expected: string): string =>
  rows.find((r) => r.expected === expected)?.title ?? "";
const OFF_TOPIC_TITLE = RECENCY_1208.find((r) => r.title.startsWith("Instinct and DoorDash"))?.title ?? "";
const ARCHIVE_TITLE = fixture.indexPages.find((p) => p.rule === "archive_title")?.title ?? "";

describe("replay of the recency titles (#537 AC1)", () => {
  const isCodingScoped = buildCodingScopeMatcher(TOOL_NAMES);
  // The recency pass is the only one the coding-scope rule reads.
  const verdict = (title: string): "kept" | "dropped" =>
    prefilterCandidates([{ title, discoveredVia: "recency" as const }], TOOL_NAMES).kept.length === 1
      ? "kept"
      : "dropped";

  it("2026-12-08: all 10 titles replayed, at least 9 off-topic dropped, Cognition kept", () => {
    expect(RECENCY_1208).toHaveLength(10);
    const results = RECENCY_1208.map((r) => ({ ...r, verdict: verdict(r.title) }));
    const cognition = results.filter((r) => r.expected === "keep");
    expect(cognition.map((r) => r.title)).toEqual([
      "AI coding startup Cognition wants companies to hack themselves before attackers do - Axios",
    ]);
    expect(cognition[0].verdict).toBe("kept");
    const offTopic = results.filter((r) => r.expected !== "keep");
    expect(offTopic.filter((r) => r.verdict === "dropped").length).toBeGreaterThanOrEqual(9);
    for (const r of results.filter((x) => x.expected === "drop")) expect(r.verdict, r.title).toBe("dropped");
  });

  it("2026-12-05: the Cognition valuation item is kept and the 9 off-topic titles drop", () => {
    expect(RECENCY_1205).toHaveLength(10);
    expect(verdict(titleOf(RECENCY_1205, "keep"))).toBe("kept");
    const others = RECENCY_1205.filter((r) => r.expected !== "keep");
    expect(others.filter((r) => verdict(r.title) === "dropped").length).toBe(9);
  });

  it("keeps tracked-tool and vendor news, including a bare versioned name", () => {
    // Synthetic titles: the false-drop guard, not replay data.
    for (const title of [
      "Cursor 3.0 brings background agents to the editor",
      "Cursor ships background agents for large monorepos",
      "Devin learns to triage incidents",
      "Warp 2.0 adds agent mode",
      "Claude Code gets a web version",
      "GitHub Copilot adds a coding agent to pull requests",
      "Tabnine raises a Series C",
      "Anysphere hires a new CFO",
      "OpenAI Codex now runs in the terminal",
      "Windsurf IDE ships a new model picker",
      "Developers adopt agentic workflows for refactoring",
      // #537 critic: software-development vocabulary with no "code" or "developer".
      "Claude Opus 5.5 tops SWE-bench Verified",
      "Agentic workflows reach the enterprise",
      "Vibe coding goes mainstream",
      "The vibe-code era of app builders",
    ]) {
      expect(isCodingScoped({ title }), title).toBe(true);
    }
  });

  it.each([
    ["Lovable raises $330M at a $6.6B valuation", "Swedish startup Lovable lets anyone build apps by chatting with AI"],
    ["Factory raises $50M for its Droids", "agents for software development"],
    ["Startup Lovable launches a team plan", ""],
    ["Investors say Factory ships Droids to enterprises", ""],
  ])("keeps a common-word tool name in tool-news position: %s", (title, content) => {
    expect(isCodingScoped({ title, content }), title).toBe(true);
  });

  it("matches the snippet when the title names no coding term", () => {
    expect(
      isCodingScoped({ title: "A quiet launch", content: "The update lets developers review pull requests faster." })
    ).toBe(true);
  });

  // #537: the 14-day replay wrongly dropped two ingested articles, a bare "Codex"
  // item and an open-weights model release. Synthetic titles of the same shape.
  it.each([
    "OpenAI brings Codex to ChatGPT Business plans",
    "Codex gets a cloud sandbox",
    "Amazon releases Ergo, an open-weights model for agents",
    "Amazon's Ergo is an open-weight model",
    "Ergo ships with open weights under Apache 2.0",
  ])("keeps a recency title naming bare Codex or open weights: %s", (title) => {
    expect(verdict(title)).toBe("kept");
  });

  it("still drops every 12-08 and 12-05 off-topic title after the Codex and open-weight terms", () => {
    const offTopic = [...RECENCY_1208, ...RECENCY_1205].filter((r) => r.expected === "drop");
    expect(offTopic).toHaveLength(17);
    for (const r of offTopic) expect(verdict(r.title), r.title).toBe("dropped");
  });

  it("does not keep general news on a common-word tool name", () => {
    // Synthetic: "Continue", "Factory" and "Warp" are tracked names and ordinary words,
    // here neither first in the title nor followed by a release verb.
    for (const title of ["Talks Continue As Factory Output Slows", "Funding Hits Warp Speed For AI Startups"]) {
      expect(isCodingScoped({ title }), title).toBe(false);
    }
  });
});

describe("replay of the 2026-12-05 and 2026-12-08 index pages (#537 AC2)", () => {
  it("the fixture carries the four index pages with their hosts", () => {
    expect(fixture.indexPages.map((p) => [p.title, p.domain])).toEqual([
      ["Engineering", "www.anthropic.com"],
      ["Home \\ Anthropic", "www-cdn.anthropic.com"],
      ["Research Archives - The JetBrains Blog", "blog.jetbrains.com"],
      ["Research - Page 2 of 5 - The JetBrains Blog", "blog.jetbrains.com"],
    ]);
  });

  it.each(fixture.indexPages.map((p) => [p.title, p.rule]))("drops %s with rule %s", (title, rule) => {
    expect(indexPageRule({ title })).toBe(rule);
    const { dropped } = prefilterCandidates([{ title, discoveredVia: "window" as const }], TOOL_NAMES);
    expect(dropped.map((d) => [d.outcome, d.reason])).toEqual([["skipped_index_page", rule]]);
  });

  it.each([
    [{ title: "Research - Page 2" }, "paged_listing"],
    [{ title: "Category: AI", url: "https://example.com/category/ai/" }, "listing_path"],
    [{ title: "Posts", url: "https://example.com/tag/ai-coding/" }, "listing_path"],
    [{ title: "Latest", url: "https://example.com/blog/page/3/" }, "listing_path"],
    [{ title: "Anthropic", url: "https://www.anthropic.com/" }, "homepage"],
    [{ title: "Example", url: "https://example.com/en" }, "homepage"],
  ])("drops %j with rule %s", (candidate, rule) => {
    expect(indexPageRule(candidate)).toBe(rule);
  });

  it.each([
    { title: "Claude Code best practices \\ Anthropic", url: "https://www.anthropic.com/engineering/claude-code-best-practices" },
    { title: "Internet Archive wins appeal over lending", url: "https://techcrunch.com/2026/12/08/internet-archive/" },
    { title: "Mellum: a code completion model - The JetBrains Blog", url: "https://blog.jetbrains.com/ai/2026/12/mellum/" },
  ])("keeps the article page %j", (candidate) => {
    expect(indexPageRule(candidate)).toBeNull();
  });
});

describe("prefilterCandidates (#537)", () => {
  // #516: the coding-scope rule applies to every pass, a recency URL a window pass also returned included.
  it("applies the coding-scope rule to every pass, and the index rule to every pass", () => {
    const items = [
      { url: "https://a.example/1", title: OFF_TOPIC_TITLE, discoveredVia: "recency" as const },
      { url: "https://a.example/2", title: OFF_TOPIC_TITLE, discoveredVia: "window" as const },
      { url: "https://a.example/3", title: ARCHIVE_TITLE, discoveredVia: "window" as const },
      { url: "https://a.example/4", title: ARCHIVE_TITLE, discoveredVia: "recency" as const },
      { url: "https://a.example/5", title: "Cursor 3.0 is out", discoveredVia: "recency" as const },
      // #537 critic: a window pass also returned this URL, so it is not recency-only.
      { url: "https://a.example/6", title: OFF_TOPIC_TITLE, discoveredVia: "recency" as const, alsoInWindowPass: true },
    ];

    const { kept, dropped } = prefilterCandidates(items, TOOL_NAMES);

    expect(kept.map((k) => k.url)).toEqual(["https://a.example/5"]);
    expect(dropped.map((d) => [d.item.url, d.outcome, d.reason])).toEqual([
      ["https://a.example/1", "skipped_off_topic", "not_coding_scoped"],
      ["https://a.example/2", "skipped_off_topic", "not_coding_scoped"],
      ["https://a.example/3", "skipped_index_page", "archive_title"],
      ["https://a.example/4", "skipped_index_page", "archive_title"],
      ["https://a.example/6", "skipped_off_topic", "not_coding_scoped"],
    ]);
  });
});

describe("dedupeSearchResultsPreferRecency marks a URL a window pass also returned (#537)", () => {
  const r = (url: string, discoveredVia: "recency" | "window"): TavilySearchResult => ({
    title: "t",
    url,
    description: "",
    source: "example.com",
    publishedDate: null,
    score: 0.5,
    discoveredVia,
  });

  it.each([
    ["recency first", ["recency", "window"] as const],
    ["window first", ["window", "recency"] as const],
  ])("%s: keeps the recency object and flags it", (_label, order) => {
    const items = order.map((via) => r("https://example.com/a", via));
    const recencyObject = items.find((i) => i.discoveredVia === "recency");
    const [kept, ...rest] = [...dedupeSearchResultsPreferRecency(items)];
    expect(rest).toHaveLength(0);
    expect(kept).toBe(recencyObject); // same object, so per-pass attribution is unchanged
    expect(kept.alsoInWindowPass).toBe(true);
  });

  it("leaves a recency-only URL unflagged", () => {
    const [kept] = dedupeSearchResultsPreferRecency([r("https://example.com/a", "recency"), r("https://example.com/b", "window")]);
    expect(kept.alsoInWindowPass).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Pipeline: outcomes, scorer input and per-pass counts (#537 AC2, AC3)
// ---------------------------------------------------------------------------

const ON_TOPIC = "The release adds background agents, code review and a terminal mode for developers. ".repeat(8);
const OFF_TOPIC = "Retail partners expand delivery robots across several cities this quarter, executives said. ".repeat(8);

function result(id: string, title: string, content: string) {
  return {
    title,
    url: `https://${id}.example.com/story`,
    content,
    score: 0.9,
    published_date: new Date(NOW.getTime() - DAY_MS).toISOString(),
  };
}

const RUN_DROPS = {
  recency: [
    result("recency-off", OFF_TOPIC_TITLE, OFF_TOPIC),
    result("recency-cognition", titleOf(RECENCY_1208, "keep"), ON_TOPIC),
  ],
  primary: [
    result("primary-archive", ARCHIVE_TITLE, ON_TOPIC),
    { ...result("primary-home", "Anthropic", ON_TOPIC), url: "https://www.anthropic.com/" },
    // #516: a window-pass item outside the coding scope is dropped like a recency one.
    result("primary-window-off", OFF_TOPIC_TITLE, OFF_TOPIC),
  ],
};

// #537 critic: the same off-topic URL from the recency and the primary pass.
const RUN_OVERLAP = {
  recency: [result("both-off", OFF_TOPIC_TITLE, OFF_TOPIC)],
  primary: [result("both-off", OFF_TOPIC_TITLE, OFF_TOPIC)],
};

function fakeTavily(passes: { recency: unknown[]; primary: unknown[] }) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
    if (!String(target).includes("tavily.com/search")) throw new Error(`unexpected fetch ${String(target)}`);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const results =
      body["time_range"] === "day" ? passes.recency : body["query"] === VENDOR_RELEASE_QUERY ? [] : passes.primary;
    return { ok: true, json: async () => ({ query: "q", results, response_time: 0.1 }) } as unknown as Response;
  });
}

function newService() {
  const service = new AutomatedIngestionService();
  const internal = service as unknown as Record<string, unknown>;
  internal._tavilySearchService = new TavilySearchService("test-key");
  internal._braveSearchService = { isAvailable: () => false, searchAINews: vi.fn() };
  const batchAssess = vi.fn(async (items: Array<{ url: string }>) =>
    items.map(() => ({
      shouldIngest: false,
      qualityScore: 3,
      relevanceScore: 3,
      credibilityScore: 3,
      reasoning: "fixture",
      estimatedCost: 0,
    }))
  );
  internal._articleQualityService = { batchAssess };
  internal._articleIngestionService = { ingestArticle: vi.fn() };
  return { service, batchAssess };
}

describe("daily run with the prefilter (#537)", () => {
  beforeEach(() => {
    state.setPayloads.length = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("records each drop with its own reason, keeps it from the scorer, and counts it per pass", async () => {
    fakeTavily(RUN_DROPS);
    const warn = vi.spyOn(loggers.api, "warn");
    const { service, batchAssess } = newService();

    const run = await service.runDailyDiscovery({ days: 14 });

    const scored = batchAssess.mock.calls.flatMap((c) => c[0].map((a) => a.url));
    expect(scored.sort()).toEqual(["https://recency-cognition.example.com/story"]);

    const outcomes = run.candidateOutcomes.map((o) => [o.url, o.discoveredVia, o.outcome, o.reason]);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        ["https://recency-off.example.com/story", "recency", "skipped_off_topic", "not_coding_scoped"],
        ["https://primary-window-off.example.com/story", "window", "skipped_off_topic", "not_coding_scoped"],
        ["https://primary-archive.example.com/story", "window", "skipped_index_page", "archive_title"],
        ["https://www.anthropic.com/", "window", "skipped_index_page", "homepage"],
      ])
    );

    const summary = warn.mock.calls.find((c) => c[0] === RUN_SUMMARY_MSG)?.[1] as Record<string, unknown>;
    expect(summary.droppedOffTopic).toBe(2);
    expect(summary.droppedIndexPage).toBe(2);
    const passes = summary.passes as Record<string, Record<string, number>>;
    expect(passes.recency).toMatchObject({ discovered: 2, droppedOffTopic: 1, droppedIndexPage: 0, candidates: 1, rejected: 1 });
    expect(passes.primary).toMatchObject({ discovered: 3, droppedOffTopic: 1, droppedIndexPage: 2, candidates: 0, rejected: 0 });
    for (const stage of ["droppedOffTopic", "droppedIndexPage"]) {
      const sum = Object.values(passes).reduce((total, p) => total + p[stage], 0);
      expect(sum, stage).toBe(summary[stage]);
    }

    // The persisted run_counts copy carries the same per-pass counts.
    const final = state.setPayloads.filter((p) => p.candidateOutcomes !== undefined).at(-1);
    const persisted = (final?.candidateOutcomes as Array<Record<string, unknown>>)[0];
    expect(persisted["passes"]).toEqual(summary.passes);
  });

  it("drops an off-topic URL the primary pass also returned, still tagged recency (#516)", async () => {
    fakeTavily(RUN_OVERLAP);
    const warn = vi.spyOn(loggers.api, "warn");
    const { service, batchAssess } = newService();

    const run = await service.runDailyDiscovery({ days: 14 });

    const scored = batchAssess.mock.calls.flatMap((c) => c[0].map((a) => a.url));
    expect(scored).toEqual([]);
    const outcomes = run.candidateOutcomes.map((o) => [o.url, o.discoveredVia, o.outcome]);
    expect(outcomes).toEqual([["https://both-off.example.com/story", "recency", "skipped_off_topic"]]);
    const summary = warn.mock.calls.find((c) => c[0] === RUN_SUMMARY_MSG)?.[1] as Record<string, unknown>;
    expect(summary.droppedOffTopic).toBe(1);
  });

  it("records social, section-front and slugless-root drops as index pages, and scores the article", async () => {
    const at = (url: string, title: string) => ({ ...result("x", title, ON_TOPIC), url });
    fakeTavily({
      recency: [],
      primary: [
        at("https://www.linkedin.com/posts/jane-doe_ai-coding-agents-activity-7271234567890-AbCd/", "Jane Doe on LinkedIn"),
        at("https://www.theregister.com/software/", "Software"),
        at("https://vercel.com/changelog", "Changelog - Vercel"),
        at("https://vercel.com/changelog/some-feature", "Vercel ships a coding agent SDK"),
      ],
    });
    const warn = vi.spyOn(loggers.api, "warn");
    const { service, batchAssess } = newService();

    const run = await service.runDailyDiscovery({ days: 14 });

    const scored = batchAssess.mock.calls.flatMap((c) => c[0].map((a) => a.url));
    expect(scored).toEqual(["https://vercel.com/changelog/some-feature"]);
    const outcomes = run.candidateOutcomes.map((o) => [o.url, o.outcome, o.reason]);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        [
          "https://www.linkedin.com/posts/jane-doe_ai-coding-agents-activity-7271234567890-AbCd/",
          "skipped_index_page",
          "social_post",
        ],
        ["https://www.theregister.com/software/", "skipped_index_page", "section_front"],
        ["https://vercel.com/changelog", "skipped_index_page", "slugless_root"],
      ])
    );
    const summary = warn.mock.calls.find((c) => c[0] === RUN_SUMMARY_MSG)?.[1] as Record<string, unknown>;
    expect(summary.droppedIndexPage).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// #537 follow-up (run 7794534b): social, section-front and slugless-root URLs
// reached the scorer. Each rule is anchored to the end of the path, so an
// article under the same root stays.
// ---------------------------------------------------------------------------

describe("URL path rules for social, section-front and slugless-root pages (#537)", () => {
  it.each([
    ["https://www.linkedin.com/posts/jane-doe_ai-coding-agents-activity-7271234567890-AbCd/", "social_post"],
    ["https://www.linkedin.com/pulse/why-ai-coding-agents-matter-jane-doe/", "social_post"],
    ["https://www.linkedin.com/feed/update/urn:li:activity:7271234567890/", "social_post"],
    ["https://www.theregister.com/software/", "section_front"],
    ["https://www.theregister.com/ai_ml", "section_front"],
    // A lone two-letter segment reads as a locale root; still dropped.
    ["https://venturebeat.com/ai/", "homepage"],
    ["https://vercel.com/changelog", "slugless_root"],
    ["https://vercel.com/changelog/", "slugless_root"],
    ["https://github.com/acme/agent-cli/releases", "slugless_root"],
    ["https://docs.example.com/product/whats-new/", "slugless_root"],
    ["https://openai.com/index/", "slugless_root"],
    // Already a single-segment SECTION_WORDS path before this change.
    ["https://openai.com/news/", "listing_path"],
  ])("drops %s with rule %s", (url, rule) => {
    expect(indexPageRule({ url })).toBe(rule);
    const { kept, dropped } = prefilterCandidates([{ url, discoveredVia: "window" as const }], TOOL_NAMES);
    expect(kept).toHaveLength(0);
    expect(dropped.map((d) => [d.outcome, d.reason])).toEqual([["skipped_index_page", rule]]);
  });

  it.each([
    // The LinkedIn rule is host-anchored: the same path on another host is an article.
    "https://example.com/posts/how-we-ship-coding-agents",
    "https://notlinkedin.com/posts/jane-doe_ai-coding-agents/",
    // A section front only with nothing after the segment.
    "https://www.theregister.com/2026/12/10/some_story/",
    "https://www.theregister.com/software/ai_ml/some_story/",
    // A two-letter category is not a locale: `/ai/<slug>` is an article.
    "https://venturebeat.com/ai/anthropic-launches-claude-code-review",
    "https://venturebeat.com/ai/anthropic-launches-claude-code-review/",
    "https://techcrunch.com/ai/anthropic-launches-claude-code-review",
    // Slugless roots only at the end of the path.
    "https://vercel.com/changelog/some-feature",
    "https://openai.com/index/some-model-release/",
    "https://openai.com/index/some-model-release",
    "https://example.com/blog/the-changelog-we-wanted",
  ])("keeps the article %s", (url) => {
    expect(indexPageRule({ url })).toBeNull();
    const candidate = { url, title: "Cursor 3.0 ships background agents", discoveredVia: "window" as const };
    expect(prefilterCandidates([candidate], TOOL_NAMES).kept).toHaveLength(1);
  });
});
