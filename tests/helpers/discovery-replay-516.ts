/**
 * Replay of a recorded candidate list through the OLD and the NEW selection logic (#516).
 *
 * Why: the daily run's yield is judged on a few counts (candidates, assessed, relevance below
 * 5, previouslyRejected, LLM calls). Changing the filter, the memory and the date check should
 * be shown against what the production runs of 2026-12-18, 12-19 and 12-20 recorded, with no
 * network, no database and no paid call.
 * What: `replayRun` takes one run of tests/fixtures/discovery-replay-516.json and applies either
 * logic. OLD is the pre-#516 selection, written out here: index-page rule, coding-scope rule on
 * recency-only results on title and snippet (the snippet is not in the fixture; see replayRun), the freshness gate, a
 * raw-URL rejected memory, and the page date read only at insert. NEW calls the shipped
 * functions: prefilterCandidates, dedupeByIdentity, RejectedUrlMemory and stalePageDate. Drops
 * the fixture cannot recompute (a URL already ingested, a semantic duplicate) are taken as
 * recorded and applied to both. A candidate the new logic assesses that the run did not assess has
 * no score and is reported as unknown, never guessed; a candidate that passed quality carries only
 * the bound ">=7" (INGEST_THRESHOLDS), never a score.
 * Test: `tests/unit/discovery-replay-516.test.ts`; print with `npx tsx scripts/replay-discovery-516.ts`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import fixture from "../fixtures/discovery-replay-516.json";
import { buildCodingScopeMatcher, indexPageRule, prefilterCandidates } from "../../lib/services/candidate-prefilter";
import { passesFreshnessGate, RejectedUrlMemory, type RejectionReason } from "../../lib/services/automated-ingestion.service";
import { stalePageDate } from "../../lib/services/page-published-date";
import { DISCOVERY_FEEDS, readFeedItems, selectFeedCandidates, type FeedReports } from "../../lib/services/feed-discovery";
import { parseRss } from "../../lib/services/feed-parser";
import { dedupeByIdentity, UrlIdentityIndex } from "../../lib/services/url-identity";

export interface ReplayRow {
  url: string;
  title: string;
  sourceHost: string;
  pass: string;
  discoveredVia: "recency" | "window";
  publishedDate: string | null;
  pageDate: string | null;
  relevance: number | null;
  average: number | null;
  relevanceBound?: string;
  averageBound?: string;
  outcome: string;
  reason: string | null;
}
export interface ReplayRun {
  runId: string;
  runDate: string;
  recorded: Record<string, number>;
  candidates: ReplayRow[];
}
export type ReplayLogic = "old" | "new";

export interface ReplayResult {
  logic: ReplayLogic;
  runId: string;
  candidates: number;
  assessed: number;
  /** Assessed rows whose relevance is known to be below 5; unknown rows are not counted. */
  relevanceBelow5: number;
  /** Assessed rows whose relevance is unknown (assessed here, not in the run). */
  unknownAssessed: number;
  /** A number, a bound such as ">=7", or "unknown". */
  medianRelevance: string;
  previouslyRejected: number;
  previouslyRejectedReassessed: number;
  llmCalls: { quality: number; analysis: number };
  /**
   * Paid calls. `search`: one per recorded pass, identical for both logics (the replay does not change
   * what a pass asks). `extractMax`: a ceiling on Tavily Extract calls, taking every candidate that reaches
   * content prep as lacking a usable search snippet (snippet length is not recorded). The page-date probe is a
   * plain HTTP GET and is not counted: it calls no paid provider.
   */
  paid: { search: number; extractMax: number };
  /** Rows dropped before assessment by the coding-scope rule (recorded scores where the run assessed them). */
  scopeDrops: ReplayRow[];
  /** Rows the replay assessed, for the caller's own checks. */
  assessedRows: ReplayRow[];
  /** Why each row left before assessment: index_page, scope, stale_gate, identity_duplicate, url_duplicate, memory, semantic, page_date. */
  droppedBy: Map<ReplayRow, string>;
  counts: { droppedIndexPage: number; droppedOffTopic: number; stale: number; staleByPageDate: number; urlDuplicates: number; semanticDuplicates: number };
}

export const FIXTURE_RUNS = fixture.runs as unknown as ReplayRun[];
const TOOL_NAMES = fixture.toolNames.names;
const WINDOW_DAYS = fixture.windowDays;

const PASSED_BOUND = ">=7";
const isPassed = (row: ReplayRow): boolean => row.relevanceBound === PASSED_BOUND;
const FIXED_DROPS = new Set(["skipped_duplicate", "skipped_semantic"]);

function medianOf(rows: readonly ReplayRow[]): string {
  if (rows.length === 0) return "n/a";
  if (rows.some((r) => r.relevance === null && !isPassed(r))) return "unknown";
  // A passed row sorts above every scored row: all that is known is relevance >= 7.
  const scored = rows.filter((r) => r.relevance !== null).map((r) => r.relevance as number).sort((a, b) => a - b);
  const at = (i: number): string => (i < scored.length ? String(scored[i]) : PASSED_BOUND);
  const mid = rows.length >> 1;
  if (rows.length % 2 === 1) return at(mid);
  const [lo, hi] = [at(mid - 1), at(mid)];
  // A middle pair with a bound in it: all that is known is that the median is at least the lower value.
  if (lo === PASSED_BOUND || hi === PASSED_BOUND) return lo === PASSED_BOUND || Number(lo) >= 7 ? PASSED_BOUND : `${lo}..${hi}`;
  return String((Number(lo) + Number(hi)) / 2);
}

/** Memory entries a run starts with: earlier runs' rejections plus this run's recorded hits. */
function memoryFor(runs: readonly ReplayRun[], runIndex: number): Array<{ url: string; reason: RejectionReason }> {
  const entries: Array<{ url: string; reason: RejectionReason }> = [];
  for (const prior of runs.slice(0, runIndex)) {
    for (const row of prior.candidates) {
      if (row.outcome === "quality_rejected") entries.push({ url: row.url, reason: "quality" });
      // Refused at insert as stale_article_date after passing quality (the five 12-19 pages).
      else if (row.outcome === "skipped_stale" && row.reason === "stale_article_date") entries.push({ url: row.url, reason: "stale" });
    }
  }
  // Remembered from runs before the fixture: the run's own recorded hit is the only evidence.
  for (const row of runs[runIndex].candidates) {
    if (row.outcome === "skipped_previously_rejected") entries.push({ url: row.url, reason: "quality" });
  }
  return entries;
}

export function replayRun(runIndex: number, logic: ReplayLogic, runs: readonly ReplayRun[] = FIXTURE_RUNS): ReplayResult {
  const run = runs[runIndex];
  const nowMs = Date.parse(run.runDate);
  const memoryEntries = memoryFor(runs, runIndex);
  const counts = { droppedIndexPage: 0, droppedOffTopic: 0, stale: 0, staleByPageDate: 0, urlDuplicates: 0, semanticDuplicates: 0 };
  const scopeDrops: ReplayRow[] = [];
  const droppedBy = new Map<ReplayRow, string>();
  const note = (rows: readonly ReplayRow[], stage: string): void => rows.forEach((r) => droppedBy.set(r, stage));

  // 1. Index pages and the coding-scope rule.
  // OLD read the snippet for a recency result; the fixture has none, so the recorded outcome stands in for
  // that evidence: recorded as dropped off-topic = no snippet match; anything else = the snippet matched.
  const snippetMatched = (row: ReplayRow): boolean => row.discoveredVia === "recency" && row.outcome !== "skipped_off_topic";
  let kept: ReplayRow[];
  if (logic === "old") {
    const inScope = buildCodingScopeMatcher(TOOL_NAMES);
    kept = run.candidates.filter((row) => {
      if (indexPageRule(row)) {
        counts.droppedIndexPage++;
        droppedBy.set(row, "index_page");
        return false;
      }
      if (row.discoveredVia === "recency" && !snippetMatched(row) && !inScope({ title: row.title })) {
        counts.droppedOffTopic++;
        scopeDrops.push(row);
        droppedBy.set(row, "scope");
        return false;
      }
      return true;
    });
  } else {
    const out = prefilterCandidates(run.candidates, TOOL_NAMES);
    counts.droppedIndexPage = out.dropped.filter((d) => d.outcome === "skipped_index_page").length;
    note(out.dropped.filter((d) => d.outcome === "skipped_index_page").map((d) => d.item), "index_page");
    // #516: the new rule reads title and URL words only; the snippet no longer rescues a recency item.
    const offTopic = out.dropped.filter((d) => d.outcome === "skipped_off_topic");
    for (const drop of offTopic) scopeDrops.push(drop.item);
    note(offTopic.map((d) => d.item), "scope");
    counts.droppedOffTopic = scopeDrops.length;
    const dropped = new Set(out.dropped.map((d) => d.item));
    kept = run.candidates.filter((row) => !dropped.has(row));
  }

  // 2. Freshness gate on the provider date (unchanged).
  const fresh = kept.filter((row) => {
    const ok = passesFreshnessGate({ publishedDate: row.publishedDate, discoveredVia: row.discoveredVia }, nowMs, WINDOW_DAYS);
    if (!ok) {
      counts.stale++;
      droppedBy.set(row, "stale_gate");
    }
    return ok;
  });
  const candidates = fresh.length;

  // 3. URL identity: in-run dedup (new only), then drops the fixture cannot recompute.
  let unique = fresh;
  if (logic === "new") {
    const identity = dedupeByIdentity(fresh);
    unique = identity.kept;
    note(identity.dropped, "identity_duplicate");
  }
  const afterUrlDup = unique.filter((row) => {
    if (row.outcome !== "skipped_duplicate") return true;
    counts.urlDuplicates++;
    droppedBy.set(row, "url_duplicate");
    return false;
  });

  // 4. Rejected-URL memory: raw URL (old) or URL identity (new).
  const rawMemory = new Set(memoryEntries.map((e) => e.url));
  const identityMemory = new RejectedUrlMemory(memoryEntries);
  const remembered = (row: ReplayRow): boolean => (logic === "old" ? rawMemory.has(row.url) : identityMemory.match(row.url) !== null);
  const previouslyRejected = afterUrlDup.filter(remembered).length;
  const afterMemory = afterUrlDup.filter((row) => !remembered(row));
  note(afterUrlDup.filter(remembered), "memory");
  const afterSemantic = afterMemory.filter((row) => {
    if (row.outcome !== "skipped_semantic") return true;
    counts.semanticDuplicates++;
    droppedBy.set(row, "semantic");
    return false;
  });

  // 5. Page date before assessment (new only): a known structured page date outside the window.
  const assessedRows = afterSemantic.filter((row) => {
    if (logic === "old" || row.pageDate === null) return true;
    const stale = stalePageDate({ value: row.pageDate, strength: "structured" }, nowMs, WINDOW_DAYS) !== null;
    if (stale) {
      counts.staleByPageDate++;
      droppedBy.set(row, "page_date");
    }
    return !stale;
  });

  // 6. Reassessed: assessed candidates whose identity the memory holds (target 0).
  const previouslyRejectedReassessed = assessedRows.filter((row) => identityMemory.match(row.url) !== null).length;

  // 7. LLM calls: one quality call per assessed row; one analysis call per row that passed quality and was
  //    not refused for its body (the body refusal precedes the analysis call). Rows without a recorded
  //    verdict are not guessed.
  const unknownAssessed = assessedRows.filter((row) => !FIXED_DROPS.has(row.outcome) && !isScoredOrPassed(row)).length;
  const analysis = assessedRows.filter((row) => isPassed(row) && row.outcome !== "extraction_failed").length;
  const known = assessedRows.filter(isScoredOrPassed);

  return {
    logic,
    runId: run.runId,
    candidates,
    assessed: assessedRows.length,
    relevanceBelow5: assessedRows.filter((r) => r.relevance !== null && r.relevance < 5).length,
    unknownAssessed,
    medianRelevance: unknownAssessed > 0 ? "unknown" : medianOf(known),
    previouslyRejected,
    previouslyRejectedReassessed,
    llmCalls: { quality: assessedRows.length, analysis },
    paid: { search: new Set(run.candidates.map((row) => row.pass)).size, extractMax: assessedRows.length },
    scopeDrops,
    assessedRows,
    droppedBy,
    counts,
  };
}

function isScoredOrPassed(row: ReplayRow): boolean {
  return row.relevance !== null || isPassed(row);
}

/** A printable table of both logics for every run, plus the rows the new scope rule drops. */
export function renderReplay(runs: readonly ReplayRun[] = FIXTURE_RUNS): string {
  const lines: string[] = [];
  runs.forEach((run, index) => {
    lines.push(`run ${run.runId} (${run.runDate})`);
    lines.push("  logic  candidates assessed rel<5 unknown median  prevRej reassessed llm(quality+analysis) search extract(max)");
    for (const logic of ["old", "new"] as const) {
      const r = replayRun(index, logic, runs);
      lines.push(
        `  ${logic.padEnd(5)}  ${String(r.candidates).padStart(10)} ${String(r.assessed).padStart(8)} ${String(r.relevanceBelow5).padStart(5)} ${String(
          r.unknownAssessed
        ).padStart(7)} ${r.medianRelevance.padEnd(7)} ${String(r.previouslyRejected).padStart(7)} ${String(r.previouslyRejectedReassessed).padStart(10)} ${r.llmCalls.quality}+${r.llmCalls.analysis}=${
          r.llmCalls.quality + r.llmCalls.analysis
        } ${String(r.paid.search).padStart(14)} ${String(r.paid.extractMax).padStart(11)}`
      );
    }
    const dropped = replayRun(index, "new", runs).scopeDrops;
    const oldDropped = new Set(replayRun(index, "old", runs).scopeDrops);
    const bucket = (row: ReplayRow): string =>
      isPassed(row) ? "PASSED QUALITY (relevance >=7, average >=7)" : row.relevance !== null ? "assessed in the run, rejected" : "not assessed in the run";
    const fresh = dropped.filter((row) => !oldDropped.has(row));
    lines.push(`  new scope rule drops ${dropped.length} (${fresh.length} the old rule kept):`);
    for (const row of fresh) {
      const score = row.relevance !== null ? `rel ${row.relevance} avg ${row.average?.toFixed(1)}` : isPassed(row) ? "bound >=7" : `outcome ${row.outcome}`;
      lines.push(`    - [${row.pass}] ${bucket(row)} | ${score} | ${row.sourceHost} | ${row.title.slice(0, 64)}`);
    }
    const result = replayRun(index, "new", runs);
    const oldResult = replayRun(index, "old", runs);
    lines.push("  recency items (old -> new; A = assessed, - = not assessed):");
    for (const row of run.candidates.filter((r) => r.discoveredVia === "recency")) {
      const score = row.relevance !== null ? `rel ${row.relevance}` : isPassed(row) ? "bound >=7" : `outcome ${row.outcome}`;
      lines.push(
        `    ${oldResult.assessedRows.includes(row) ? "A" : "-"} -> ${result.assessedRows.includes(row) ? "A" : "-"} ${score.padEnd(22)} ${row.title.slice(0, 66)}`
      );
    }
    const lost = run.candidates.filter((row) => (isPassed(row) || row.outcome === "ingested") && result.droppedBy.has(row));
    lines.push(`  ingested or passed quality in the run, dropped by the new logic: ${lost.length}`);
    for (const row of lost) lines.push(`    - ${row.outcome} | dropped by ${result.droppedBy.get(row)} | ${row.sourceHost} | ${row.title.slice(0, 64)}`);
  });
  return lines.join("\n");
}

/** One run's candidate list with the feed pass added, and what the feed stage did for it. */
export interface FeedReplay {
  run: ReplayRun;
  reports: FeedReports;
  /** Snapshot items dated after the run; the feed did not list them yet, so they are left out. */
  notYetPublished: number;
}

const FEED_SNAPSHOT_DIR = join(__dirname, "../fixtures/feeds-516");

/**
 * Adds the feed pass (#516 PR 2) to each recorded run with the shipped functions: parseRss,
 * readFeedItems and selectFeedCandidates. The snapshot was taken on 2026-12-20, so for the earlier
 * runs it is approximate: an item edited or removed since is not seen, and `items` counts the trimmed
 * snapshot (or the bodies in `dir`), not the live feed of that day. No run scored a feed item; each is
 * given the outcome `quality_rejected` without a score, the worst case for the memory of the next runs.
 */
export function withFeedPass(
  runs: readonly ReplayRun[] = FIXTURE_RUNS,
  bodyOf: (feedName: string) => string = (name) => readFileSync(join(FEED_SNAPSHOT_DIR, `${name}.xml`), "utf8")
): FeedReplay[] {
  const parsed = new Map(DISCOVERY_FEEDS.map((feed) => [feed.name, parseRss(bodyOf(feed.name))]));
  return runs.map((run) => {
    const nowMs = Date.parse(run.runDate);
    let notYetPublished = 0;
    const read = DISCOVERY_FEEDS.map((feed) => {
      const all = parsed.get(feed.name) ?? [];
      const published = all.filter((item) => !(Date.parse(item.pubDate ?? "") > nowMs));
      notYetPublished += all.length - published.length;
      return { name: feed.name, ...readFeedItems(feed, published, nowMs) };
    });
    const reports: FeedReports = Object.fromEntries(read.map((r) => [r.name, r.report]));
    const { merged } = selectFeedCandidates(
      { items: read.flatMap((r) => r.items), reports },
      run.candidates,
      TOOL_NAMES,
      (row) => prefilterCandidates([row], TOOL_NAMES).kept.length === 1 && passesFreshnessGate(row, nowMs, WINDOW_DAYS)
    );
    const candidates = merged.map((row): ReplayRow =>
      "feed" in row
        ? {
            url: row.url,
            title: row.title,
            sourceHost: row.source,
            pass: "feed",
            discoveredVia: "window",
            publishedDate: row.publishedDate,
            pageDate: null,
            relevance: null,
            average: null,
            outcome: "quality_rejected",
            reason: null,
          }
        : row
    );
    return { run: { ...run, candidates }, reports, notYetPublished };
  });
}

/** Sum of one report field over the feeds. */
export const feedTotal = (reports: FeedReports, field: Exclude<keyof FeedReports[string], "status">): number =>
  Object.values(reports).reduce((sum, report) => sum + report[field], 0);

/** A printable feed-pass replay; the quality-call delta is a ceiling, since nothing scored these items. */
export function renderFeedReplay(replays: readonly FeedReplay[] = withFeedPass()): string {
  const runs = replays.map((r) => r.run);
  return replays
    .map(({ run, reports, notYetPublished }, index) => {
      const [before, after] = [replayRun(index, "new"), replayRun(index, "new", runs)];
      const n = (field: Parameters<typeof feedTotal>[1]): number => feedTotal(reports, field);
      return [
        `run ${run.runId} (${run.runDate}) with the feed pass`,
        `  snapshot items ${n("items")} (left out, dated after the run: ${notYetPublished}), read ${n("read")}, entered ${n("entered")}`,
        `  dropped: tooOld ${n("tooOld")} badLink ${n("badLink")} undated ${n("undated")} offTopic ${n("offTopic")} duplicate ${n("duplicate")} overCap ${n("overCap")}`,
        `  previouslyRejected ${before.previouslyRejected} -> ${after.previouslyRejected}, reassessed ${after.previouslyRejectedReassessed}`,
        `  quality calls ${before.llmCalls.quality} -> at most ${after.llmCalls.quality}`,
        ...run.candidates
          .filter((row) => row.pass === "feed")
          .map((row) => `    ${after.droppedBy.get(row) ?? "assessed"} | ${row.sourceHost} | ${row.title.slice(0, 70)}`),
      ].join("\n");
    })
    .join("\n");
}

export { UrlIdentityIndex };
