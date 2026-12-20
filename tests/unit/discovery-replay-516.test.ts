import { describe, expect, it } from "vitest";
import { FIXTURE_RUNS, renderReplay, replayRun, type ReplayRow, type ReplayRun } from "../helpers/discovery-replay-516";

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

  it("12-19: relevance below 5 falls from 11 of 18 assessed to 8 of 10; the 5 stale pages are never assessed", () => {
    const old = replayRun(1, "old");
    const now = replayRun(1, "new");
    expect([old.relevanceBelow5, old.assessed]).toEqual([11, 18]);
    expect([now.relevanceBelow5, now.assessed]).toEqual([8, 10]);
    expect(now.counts.staleByPageDate).toBe(5);
    expect(now.llmCalls).toEqual({ quality: 10, analysis: 1 });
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

describe("printed replay", () => {
  it("names both logics for every run", () => {
    const text = renderReplay();
    for (const run of FIXTURE_RUNS) expect(text).toContain(`run ${run.runId}`);
    expect(text).toMatch(/old\s+22\s+21/);
    // eslint-disable-next-line no-console
    console.log(text);
  });
});
