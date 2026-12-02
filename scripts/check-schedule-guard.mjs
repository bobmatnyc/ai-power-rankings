#!/usr/bin/env node
/**
 * Schedule guard for the daily scheduled checks (#516).
 *
 * Why: on 2026-12-02 GitHub Actions did not fire the 09:00Z gap-detector run or the
 *   07:15Z live-site-check run. Each workflow had one schedule and no backup, so the
 *   check, its alert and the production fallback were all lost for the day. Each
 *   workflow now has a second, later schedule. The backup must not repeat a check the
 *   primary already passed, must never read "could not tell" as "already done", and a
 *   UTC day with no scheduled run at all must become visible.
 * What: run as the first job of the workflow. It lists this workflow's `schedule` runs
 *   since AUDIT_LOOKBACK_DAYS ago through the GitHub REST API (GITHUB_TOKEN with
 *   `actions: read`), then evaluateGuard() decides:
 *   - run_check: `false` only on the backup schedule when a scheduled run earlier the
 *     same UTC day concluded `success`. Every other case is `true`, including a failed
 *     or still-running primary and every API, permission or parse error (fail open).
 *   - primary_missing: `true` on the backup schedule when no scheduled run happened
 *     earlier the same UTC day, so the alert can name the Actions schedule.
 *   - missed_days: UTC days before today with no scheduled run, counted back to the
 *     last day that had one. Only the first scheduled run of a day reports them, so a
 *     day is reported once.
 *   failedLayers() names the failed layer for alert text from the gap check's ALERT
 *   lines and the guard's result. The CLI writes its decision to $GITHUB_OUTPUT and
 *   always exits 0; the workflow treats any value but `false` as "run the check".
 * Test: `npx vitest run tests/unit/schedule-guard-516.test.ts` covers every arm of
 *   evaluateGuard() and resolveRole(), the API-error arm, failedLayers(), the CLI with a
 *   stub fetch, and the workflow wiring.
 */

import { appendFileSync } from "node:fs";

/** Days of run history read; a day with no run is reported if it falls inside. */
export const AUDIT_LOOKBACK_DAYS = 7;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const API_TIMEOUT_MS = 15_000;

/** UTC calendar day of a Date or ISO string, as `YYYY-MM-DD`. */
export function utcDay(value) {
  return new Date(value).toISOString().slice(0, 10);
}

/** The UTC day `n` days before `day` (`YYYY-MM-DD`). */
export function utcDayMinus(day, n) {
  return utcDay(new Date(`${day}T00:00:00.000Z`).getTime() - n * MS_PER_DAY);
}

/**
 * Which schedule fired this run.
 * Returns `backup` for the backup cron (or a dispatch with simulate_backup, used for
 * the drill), `primary` for any other schedule, `manual` for any other event. A cron
 * string that differs from backupCron reads as `primary`, which always checks, so a
 * drifted literal causes a duplicate check, never a skipped one.
 */
export function resolveRole({ eventName, eventSchedule, backupCron, simulateBackup }) {
  if (eventName === "schedule") {
    return backupCron && eventSchedule === backupCron ? "backup" : "primary";
  }
  if (eventName === "workflow_dispatch" && String(simulateBackup) === "true") return "backup";
  return "manual";
}

/**
 * UTC days before `today`, newest last, with no run in `runDays`, counted back from
 * yesterday to the newest day that has a run, at most `lookbackDays` days.
 */
function missedDaysBefore(today, runDays, lookbackDays) {
  const missed = [];
  for (let n = 1; n <= lookbackDays; n++) {
    const day = utcDayMinus(today, n);
    if (runDays.has(day)) break;
    missed.unshift(day);
  }
  return missed;
}

/**
 * Decides whether this run performs the check.
 *
 * @param {object} input
 * @param {"primary"|"backup"|"manual"} input.role - from resolveRole()
 * @param {Array<{id:number,event:string,status:string,conclusion:string|null,created_at:string}>|null} input.runs
 *   this workflow's runs, or null when they could not be listed
 * @param {number|string} input.currentRunId - this run's id, excluded from `runs`
 * @param {Date} input.now
 * @param {string} [input.listError] - why `runs` is null
 * @returns {{runCheck:boolean, primaryMissing:boolean, missedDays:string[],
 *   audit:"ok"|"missed"|"unknown"|"skipped", lines:string[]}}
 *   runCheck is false only when role is `backup`, runs were listed, and a scheduled run
 *   earlier today concluded `success`.
 */
export function evaluateGuard({ role, runs, currentRunId, now, listError, lookbackDays = AUDIT_LOOKBACK_DAYS }) {
  if (role === "manual") {
    return result(true, false, [], "skipped", ["SCHEDULE_GUARD role=manual run_check=true"]);
  }
  if (!Array.isArray(runs)) {
    // #516: fail open. An unknown primary state is never "already done".
    return result(true, false, [], "unknown", [
      `SCHEDULE_GUARD_ERROR could not list workflow runs: ${listError || "unknown error"}`,
      `SCHEDULE_GUARD role=${role} run_check=true reason=fail_open`,
    ]);
  }

  const today = utcDay(now);
  const scheduled = runs.filter(
    (r) => r && r.event === "schedule" && String(r.id) !== String(currentRunId) && isValidDate(r.created_at)
  );
  const earlierToday = scheduled.filter(
    (r) => utcDay(r.created_at) === today && new Date(r.created_at).getTime() <= now.getTime()
  );

  let runCheck = true;
  let primaryMissing = false;
  let reason = "primary";
  if (role === "backup") {
    if (earlierToday.some((r) => r.status === "completed" && r.conclusion === "success")) {
      runCheck = false;
      reason = "primary_succeeded";
    } else if (earlierToday.length === 0) {
      primaryMissing = true;
      reason = "primary_missing";
    } else {
      const states = earlierToday.map((r) => (r.status === "completed" ? r.conclusion : r.status)).join(",");
      reason = `primary_not_successful:${states}`;
    }
  }

  // Only the first scheduled run of the day audits earlier days, so each gap is
  // reported once; a later run's earlier-today sibling already did it.
  let missedDays = [];
  let audit = "skipped";
  if (earlierToday.length === 0) {
    const runDays = new Set(scheduled.map((r) => utcDay(r.created_at)));
    missedDays = missedDaysBefore(today, runDays, lookbackDays);
    audit = missedDays.length > 0 ? "missed" : "ok";
  }

  const lines = [`SCHEDULE_GUARD role=${role} run_check=${runCheck} reason=${reason}`];
  if (primaryMissing) lines.push(`SCHEDULE_PRIMARY_MISSING day=${today}`);
  if (missedDays.length > 0) lines.push(`SCHEDULE_MISSED days=${missedDays.join(",")}`);
  return result(runCheck, primaryMissing, missedDays, audit, lines);
}

function result(runCheck, primaryMissing, missedDays, audit, lines) {
  return { runCheck, primaryMissing, missedDays, audit, lines };
}

function isValidDate(value) {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

/** Layer label for each gap-check alert; see check-ingestion-gap.mjs. */
const ALERT_LAYERS = [
  ["ZERO_YIELD_STREAK", "Ingest ran with 0 articles"],
  ["RUN_FAILED", "Ingest run failed"],
  ["OPENROUTER_CREDITS", "Provider billing (OpenRouter)"],
  ["PROVIDER_BILLING", "Provider billing (search/extraction)"],
];

/**
 * Names the failed layer(s) for alert text.
 * STALLED or NO_RUNS_EVER reads as the Vercel cron only when no other alert shows the
 * cron firing (the same rule the workflow's fallback classification uses).
 */
export function failedLayers({ checkOutput = "", primaryMissing = false, missedDays = [] } = {}) {
  const has = (code) => checkOutput.includes(`ALERT[${code}]`);
  const layers = [];
  if (missedDays.length > 0) layers.push(`Actions schedule (no scheduled run on ${missedDays.join(", ")})`);
  if (primaryMissing) layers.push("Actions schedule (primary run missing)");
  const cronFiring = ALERT_LAYERS.some(([code]) => has(code));
  if ((has("STALLED") || has("NO_RUNS_EVER")) && !cronFiring) layers.push("Vercel cron (ingest missing)");
  for (const [code, label] of ALERT_LAYERS) if (has(code)) layers.push(label);
  return layers;
}

/**
 * Lists this workflow's schedule runs created on or after `sinceDay`.
 * Resolves to `{ runs }` or `{ runs: null, error }`; never throws.
 */
export async function listScheduledRuns({ apiUrl, repository, workflowFile, token, sinceDay, fetchImpl = fetch }) {
  if (!token) return { runs: null, error: "GITHUB_TOKEN not set" };
  if (!repository || !workflowFile) return { runs: null, error: "GITHUB_REPOSITORY or WORKFLOW_FILE not set" };
  const url =
    `${apiUrl.replace(/\/$/, "")}/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs` +
    `?event=schedule&per_page=100&created=${encodeURIComponent(`>=${sinceDay}`)}`;
  try {
    const res = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!res.ok) return { runs: null, error: `HTTP ${res.status}` };
    const body = await res.json();
    if (!body || !Array.isArray(body.workflow_runs)) return { runs: null, error: "response has no workflow_runs array" };
    return { runs: body.workflow_runs };
  } catch (err) {
    return { runs: null, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  }
}

/** Runs the guard from the environment; returns the decision and the output lines. */
export async function runGuard(env = process.env, { now = new Date(), fetchImpl = fetch } = {}) {
  const role = resolveRole({
    eventName: env.EVENT_NAME,
    eventSchedule: env.EVENT_SCHEDULE,
    backupCron: env.BACKUP_CRON,
    simulateBackup: env.SIMULATE_BACKUP,
  });
  let listed = { runs: [] };
  if (role !== "manual") {
    listed = await listScheduledRuns({
      apiUrl: env.GITHUB_API_URL || "https://api.github.com",
      repository: env.GITHUB_REPOSITORY,
      workflowFile: env.WORKFLOW_FILE,
      token: env.GITHUB_TOKEN,
      sinceDay: utcDayMinus(utcDay(now), AUDIT_LOOKBACK_DAYS),
      fetchImpl,
    });
  }
  return evaluateGuard({ role, runs: listed.runs, listError: listed.error, currentRunId: env.GITHUB_RUN_ID, now });
}

/** `$GITHUB_OUTPUT` lines for a decision. */
export function outputLines(decision) {
  return [
    `run_check=${decision.runCheck}`,
    `primary_missing=${decision.primaryMissing}`,
    `missed_days=${decision.missedDays.join(",")}`,
    `audit=${decision.audit}`,
  ];
}

async function main() {
  const decision = await runGuard();
  for (const line of decision.lines) console.log(line);
  if (decision.audit === "unknown") {
    console.log("::warning::Schedule guard could not list runs; checking anyway and skipping the missed-day audit.");
  }
  if (decision.primaryMissing) {
    console.log("::warning::Failed layer: Actions schedule (primary run missing). The backup run is performing the check.");
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${outputLines(decision).join("\n")}\n`);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    // Fail open: the workflow reads a missing run_check as "run the check".
    console.log(`SCHEDULE_GUARD_ERROR ${err instanceof Error ? err.message : String(err)}`);
    process.exit(0);
  });
}
