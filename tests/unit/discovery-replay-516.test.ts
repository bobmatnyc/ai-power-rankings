import { describe, expect, it } from "vitest";
import fixture from "../fixtures/discovery-replay-516.json";
import { prefilterCandidates } from "../../lib/services/candidate-prefilter";
import { feedTotal, FIXTURE_RUNS, renderFeedReplay, renderReplay, replayRun, withFeedPass, type ReplayRow, type ReplayRun } from "../helpers/discovery-replay-516";

/**
 * Why: #516 — the filter, memory and date changes must be shown against what the production runs
 * recorded, and the old logic must reproduce those records before its comparison means anything.
 * What: (1) the OLD replay reproduces the recorded counts of the 12-18, 12-19 and 12-20 runs;
 * (2) the NEW replay shows the effect: fewer assessed, no recorded ingest or quality pass lost to
 * the scope rule, the 5 stale 12-19 pages and the duplicate JetBrains page dropped, and
 * previouslyRejectedReassessed 0; (3) a row the new logic assesses without a recorded score is
 * reported as unknown, never guessed. The fixture holds no synthetic row; the one synthetic row
 * below lives in this test and is labelled.
 * Test: `npx vitest run tests/unit/discovery-replay-516.test.ts`.
 */

// Relevance buckets of the Run summary lines: relevance below 5 = over_2 (threshold 7 minus more than 2).
const RECORDED_RELEVANCE_BELOW_5 = { "50d59c29": undefined, ce1581bc: 11, "583cf0c8": 1 } as const;

describe("OLD replay reproduces the recorded runs", () => {
  FIXTURE_RUNS.forEach((run, index) => {
    it(`run ${run.runId}`, () => {
      const old = replayRun(index, "old");
      expect(old.candidates).toBe(run.recorded.candidates);
      expect(old.assessed).toBe(run.recorded.assessed);
      expect(old.previouslyRejected).toBe(run.recorded.previouslyRejected);
      expect(old.counts.droppedIndexPage).toBe(run.recorded.droppedIndexPage);
      expect(old.counts.droppedOffTopic).toBe(run.recorded.droppedOffTopic);
      expect(old.counts.urlDuplicates).toBe(run.recorded.urlDuplicates);
      expect(old.counts.semanticDuplicates).toBe(run.recorded.semanticDuplicates);
      expect(old.counts.stale).toBe(run.recorded.stale);
      expect(old.unknownAssessed).toBe(0);
      const recorded = RECORDED_RELEVANCE_BELOW_5[run.runId as keyof typeof RECORDED_RELEVANCE_BELOW_5];
      if (recorded !== undefined) expect(old.relevanceBelow5).toBe(recorded);
    });
  });
});

describe("NEW replay", () => {
  it("assesses fewer candidates and spends fewer LLM calls on every run", () => {
    FIXTURE_RUNS.forEach((_, index) => {
      const [old, now] = [replayRun(index, "old"), replayRun(index, "new")];
      expect(now.assessed).toBeLessThan(old.assessed);
      expect(now.llmCalls.quality + now.llmCalls.analysis).toBeLessThan(old.llmCalls.quality + old.llmCalls.analysis);
    });
  });

  it("loses no recorded ingest or quality pass to the scope rule; what it loses is named", () => {
    const lost: Array<[string, string]> = [];
    FIXTURE_RUNS.forEach((run, index) => {
      const result = replayRun(index, "new");
      for (const row of run.candidates) {
        if ((row.relevanceBound !== undefined || row.outcome === "ingested") && result.droppedBy.has(row)) {
          lost.push([result.droppedBy.get(row) as string, row.title.slice(0, 30)]);
        }
      }
    });
    expect(lost.map(([stage]) => stage).sort()).toEqual(["identity_duplicate", "page_date", "page_date", "page_date", "page_date", "page_date"]);
    expect(lost.some(([stage]) => stage === "scope")).toBe(false);
  });

  it("previouslyRejectedReassessed: 1 under the old logic on 12-20 (the ?hl=en variant), 0 under the new, on every run", () => {
    expect(FIXTURE_RUNS.map((_, i) => replayRun(i, "old").previouslyRejectedReassessed)).toEqual([0, 0, 1]);
    expect(FIXTURE_RUNS.map((_, i) => replayRun(i, "new").previouslyRejectedReassessed)).toEqual([0, 0, 0]);
  });

  it("12-19: relevance below 5 falls from 11 of 18 assessed to 2 of 4; the 5 stale pages are never assessed", () => {
    const old = replayRun(1, "old");
    const now = replayRun(1, "new");
    expect([old.relevanceBelow5, old.assessed]).toEqual([11, 18]);
    expect([now.relevanceBelow5, now.assessed]).toEqual([2, 4]);
    expect(now.counts.staleByPageDate).toBe(5);
    expect(now.llmCalls).toEqual({ quality: 4, analysis: 1 });
  });

  // A3: the median relevance of what is assessed. 12-18 stays below 5 (vendor pages hold it down); a rule for
  // them is not part of this change.
  it("median relevance per run: 12-18 stays at 4 (below 5), 12-19 reaches 5.5, 12-20 is at least 7", () => {
    expect(FIXTURE_RUNS.map((_, i) => replayRun(i, "new").medianRelevance)).toEqual(["4", "5.5", ">=7"]);
    expect(FIXTURE_RUNS.map((_, i) => replayRun(i, "old").medianRelevance)).toEqual(["3", "3.5", ">=7"]);
  });

  it("paid calls do not rise: same searches, and no more extract or LLM calls than the old logic, on every run", () => {
    FIXTURE_RUNS.forEach((_, i) => {
      const [old, now] = [replayRun(i, "old"), replayRun(i, "new")];
      expect(now.paid.search).toBe(old.paid.search);
      expect(now.paid.extractMax).toBeLessThanOrEqual(old.paid.extractMax);
      expect(now.llmCalls.quality).toBeLessThanOrEqual(old.llmCalls.quality);
      expect(now.llmCalls.analysis).toBeLessThanOrEqual(old.llmCalls.analysis);
    });
  });

  it("12-20: the JetBrains zh-hans copy is not assessed or inserted a second time", () => {
    const now = replayRun(2, "new");
    expect(now.assessedRows.some((r) => r.url.includes("/zh-hans/"))).toBe(false);
    expect(now.llmCalls.analysis).toBe(1);
  });

  it("reports a candidate it assesses without a recorded score as unknown, never a guessed score", () => {
    const base = FIXTURE_RUNS[2] as ReplayRun;
    // synthetic: a row no run assessed, whose title names a tracked tool, so the new scope rule keeps it
    const synthetic: ReplayRow = {
      url: "https://synthetic.example/news/claude-code-update",
      title: "Claude Code update (synthetic row)",
      sourceHost: "synthetic.example",
      pass: "primary",
      discoveredVia: "window",
      publishedDate: "2026-12-19T00:00:00.000Z",
      pageDate: null,
      relevance: null,
      average: null,
      outcome: "skipped_semantic",
      reason: null,
    };
    const run = { ...base, candidates: [...base.candidates, { ...synthetic, outcome: "unscored" }] };
    const result = replayRun(0, "new", [run]);
    expect(result.unknownAssessed).toBe(1);
    expect(result.medianRelevance).toBe("unknown");
  });
});

/**
 * #516 PR 2. The feed snapshots were taken on 2026-12-20, so the 12-18 and 12-19 rows are approximate.
 * Every feed item is taken as rejected on quality, the worst case for the memory of the next runs.
 */
describe("NEW replay with the vendor feed pass", () => {
  const replays = withFeedPass();
  const runs = replays.map((r) => r.run);
  const total = (field: Parameters<typeof feedTotal>[1]) => replays.map((r) => feedTotal(r.reports, field));

  it("previouslyRejected stays at 5 or fewer per run and none is reassessed", () => {
    const results = runs.map((_, i) => replayRun(i, "new", runs));
    expect(results.map((r) => r.previouslyRejected)).toEqual([0, 4, 3]);
    for (const r of results) expect(r.previouslyRejected).toBeLessThanOrEqual(5);
    expect(results.map((r) => r.previouslyRejectedReassessed)).toEqual([0, 0, 0]);
  });

  it("every item read is kept or dropped for a counted reason", () => {
    expect(total("read")).toEqual([36, 44, 44]);
    expect(total("tooOld")).toEqual([6, 18, 36]);
    expect(total("offTopic")).toEqual([20, 21, 6]);
    expect(total("entered")).toEqual([10, 5, 2]);
    for (const field of ["badLink", "undated", "futureDated", "duplicate", "overCap"] as const) {
      expect(total(field), field).toEqual([0, 0, 0]);
    }
  });

  it("adds at most 10 quality calls to a run", () => {
    const added = runs.map(
      (_, i) => replayRun(i, "new", runs).llmCalls.quality - replayRun(i, "new").llmCalls.quality
    );
    expect(added).toEqual([10, 2, 0]);
  });

  it("prints the feed counts for every run", () => {
    const text = renderFeedReplay(replays);
    for (const run of FIXTURE_RUNS) expect(text).toContain(`run ${run.runId}`);
    expect(text).toContain("quality calls 10 -> at most 20");
  });
});

describe("printed replay", () => {
  it("names both logics for every run", () => {
    const text = renderReplay();
    for (const run of FIXTURE_RUNS) expect(text).toContain(`run ${run.runId}`);
    expect(text).toMatch(/old\s+22\s+21/);
    // eslint-disable-next-line no-console
    console.log(text);
  });
});

// The scope rule reads title and URL words only. Titles are the recorded ones of the 2026-12-18..20 runs.
describe("recency scope on recorded titles (#516)", () => {
  const recency = FIXTURE_RUNS.flatMap((run) => run.candidates).filter((row) => row.discoveredVia === "recency");
  const kept = (title: string): boolean => {
    const row = recency.find((r) => r.title.startsWith(title));
    expect(row, title).toBeDefined();
    return prefilterCandidates([row as ReplayRow], fixture.toolNames.names).kept.length === 1;
  };

  it.each([
    "Jim Cramer says now is the time to scoop up shares of Amazon",
    "Anthropic soars 12% to close above $2 trillion market cap",
    "The Pre-Market Rundown: December 18, 2026",
    "OpenAI eyes retail investors in new job posting",
    "Anthropic wants to pace AI development. Wall Street is betting on acceleration",
  ])("drops business news whose title names no tool or coding term: %s", (title) => {
    expect(kept(title)).toBe(false);
  });

  it.each([
    "Google launches Gemini Helium AI model that can cut coding costs", // ingested 12-19
    "Anthropic built a programming language to verify AI-generated code", // passed quality 12-20
    "One engineer just rebuilt code review around his AI outages", // relevance 7 on 12-20
  ])("keeps the recorded good or near-miss item: %s", (title) => {
    expect(kept(title)).toBe(true);
  });

  it("does not let a snippet that names a coding term keep a business-news title", () => {
    const row = recency.find((r) => r.title.startsWith("Jim Cramer")) as ReplayRow;
    const withSnippet = { ...row, description: "Developers use AI coding agents and code review.", content: "AI coding agents" };
    expect(prefilterCandidates([withSnippet], fixture.toolNames.names).kept).toHaveLength(0);
  });
});
