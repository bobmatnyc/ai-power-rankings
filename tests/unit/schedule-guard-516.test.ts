/**
 * Backup schedule guard for the daily scheduled checks (#516).
 *
 * Why: Actions dropped the 09:00Z gap-detector and 07:15Z live-site-check runs on
 * 2026-12-02. The backup run must check when the primary is missing, must not repeat a
 * check the primary passed, and must check when it cannot tell (fail open).
 * What: evaluateGuard(), resolveRole(), failedLayers() and the CLI path (stub fetch)
 * from scripts/check-schedule-guard.mjs, plus the wiring in both workflows.
 * Test: `npx vitest run tests/unit/schedule-guard-516.test.ts`. No network.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  AUDIT_LOOKBACK_DAYS,
  evaluateGuard,
  failedLayers,
  listScheduledRuns,
  outputLines,
  resolveRole,
  runGuard,
} from "../../scripts/check-schedule-guard.mjs";

const NOW = new Date("2026-12-02T12:30:00.000Z");
const CURRENT = 900;
type Run = { id: number; event: string; status: string; conclusion: string | null; created_at: string };
const run = (id: number, created_at: string, conclusion: string | null = "success", status = "completed", event = "schedule"): Run => ({
  id,
  event,
  status,
  conclusion,
  created_at,
});
// One successful scheduled run on each of the previous days, so the audit is clean.
const history = (days = AUDIT_LOOKBACK_DAYS): Run[] =>
  Array.from({ length: days }, (_, i) => {
    const d = new Date(NOW.getTime() - (i + 1) * 86_400_000).toISOString().slice(0, 10);
    return run(100 + i, `${d}T09:04:00Z`);
  });
const backup = (runs: Run[] | null, listError?: string) =>
  evaluateGuard({ role: "backup", runs, currentRunId: CURRENT, now: NOW, listError });

describe("resolveRole (#516)", () => {
  it.each([
    [{ eventName: "schedule", eventSchedule: "23 12 * * *", backupCron: "23 12 * * *" }, "backup"],
    [{ eventName: "schedule", eventSchedule: "0 9 * * *", backupCron: "23 12 * * *" }, "primary"],
    // A drifted BACKUP_CRON reads as primary, which always checks.
    [{ eventName: "schedule", eventSchedule: "23 12 * * *", backupCron: "" }, "primary"],
    [{ eventName: "workflow_dispatch", simulateBackup: "true" }, "backup"],
    [{ eventName: "workflow_dispatch", simulateBackup: "false" }, "manual"],
    [{ eventName: "workflow_dispatch", simulateBackup: "" }, "manual"],
  ])("%o -> %s", (input, role) => {
    expect(resolveRole(input)).toBe(role);
  });
});

describe("evaluateGuard on the backup schedule (#516)", () => {
  it("skips when a scheduled run earlier today succeeded", () => {
    const d = backup([...history(), run(200, "2026-12-02T09:03:00Z")]);
    expect(d).toMatchObject({ runCheck: false, primaryMissing: false, missedDays: [], audit: "skipped" });
  });

  it("checks and flags the Actions schedule when no scheduled run happened earlier today", () => {
    const d = backup(history());
    expect(d).toMatchObject({ runCheck: true, primaryMissing: true, missedDays: [], audit: "ok" });
    expect(d.lines).toContain("SCHEDULE_PRIMARY_MISSING day=2026-12-02");
  });

  it.each([
    ["failed", run(200, "2026-12-02T09:03:00Z", "failure")],
    ["cancelled", run(200, "2026-12-02T09:03:00Z", "cancelled")],
    ["still running", run(200, "2026-12-02T09:03:00Z", null, "in_progress")],
  ])("checks again when the primary %s", (_label, primary) => {
    expect(backup([...history(), primary])).toMatchObject({ runCheck: true, primaryMissing: false, audit: "skipped" });
  });

  it("ignores its own run, dispatch runs, and yesterday's success", () => {
    const d = backup([
      ...history(),
      run(CURRENT, "2026-12-02T12:23:00Z"),
      run(300, "2026-12-02T08:00:00Z", "success", "completed", "workflow_dispatch"),
    ]);
    expect(d).toMatchObject({ runCheck: true, primaryMissing: true });
  });

  // #516 error arm: an unknown primary state must never read as "already done".
  // Pre-fix there was no backup run at all, so a dropped primary meant no check.
  it.each([["HTTP 403"], ["HTTP 500"], ["TypeError: fetch failed"], [undefined]])(
    "checks anyway when the runs could not be listed (%s)",
    (err) => {
      const d = backup(null, err);
      expect(d.runCheck).toBe(true);
      expect(d.audit).toBe("unknown");
      expect(d.missedDays).toEqual([]);
      expect(d.lines.join("\n")).toMatch(/SCHEDULE_GUARD_ERROR .*\n.*run_check=true reason=fail_open/);
    }
  );

  it("skips nothing on malformed run rows", () => {
    const d = backup([...history(), { id: 1, event: "schedule", status: "completed", conclusion: "success", created_at: "not a date" }]);
    expect(d.runCheck).toBe(true);
  });
});

describe("evaluateGuard on the primary schedule and dispatch (#516)", () => {
  it("always checks on the primary schedule", () => {
    const d = evaluateGuard({ role: "primary", runs: history(), currentRunId: CURRENT, now: NOW });
    expect(d).toMatchObject({ runCheck: true, primaryMissing: false, audit: "ok" });
  });

  it("always checks on a manual dispatch and does not audit", () => {
    const d = evaluateGuard({ role: "manual", runs: [], currentRunId: CURRENT, now: NOW });
    expect(d).toMatchObject({ runCheck: true, audit: "skipped", missedDays: [] });
  });
});

describe("missed-day audit (#516)", () => {
  it("reports a UTC day with no scheduled run", () => {
    const runs = history().filter((r) => !r.created_at.startsWith("2026-12-01"));
    const d = evaluateGuard({ role: "primary", runs, currentRunId: CURRENT, now: NOW });
    expect(d).toMatchObject({ audit: "missed", missedDays: ["2026-12-01"] });
    expect(d.lines).toContain("SCHEDULE_MISSED days=2026-12-01");
  });

  it("reports every consecutive missed day back to the last day that had a run", () => {
    const runs = history().filter((r) => !/2026-12-01|2026-11-30/.test(r.created_at));
    const d = evaluateGuard({ role: "backup", runs, currentRunId: CURRENT, now: NOW });
    expect(d.missedDays).toEqual(["2026-11-30", "2026-12-01"]);
  });

  it("counts a backup-only day as a day with a scheduled run", () => {
    const runs = history().map((r) => (r.created_at.startsWith("2026-12-01") ? run(r.id, "2026-12-01T12:25:00Z") : r));
    expect(evaluateGuard({ role: "primary", runs, currentRunId: CURRENT, now: NOW }).missedDays).toEqual([]);
  });

  it("is left to the first scheduled run of the day, so a gap is reported once", () => {
    const runs = [...history().filter((r) => !r.created_at.startsWith("2026-12-01")), run(200, "2026-12-02T09:03:00Z", "failure")];
    expect(backup(runs)).toMatchObject({ audit: "skipped", missedDays: [] });
  });

  it("caps the report at the lookback when no run is found", () => {
    expect(backup([]).missedDays).toHaveLength(AUDIT_LOOKBACK_DAYS);
  });
});

describe("failedLayers (#516)", () => {
  it.each([
    ["ALERT[STALLED] last run 27h ago", false, ["Vercel cron (ingest missing)"]],
    ["ALERT[NO_RUNS_EVER]", false, ["Vercel cron (ingest missing)"]],
    ["ALERT[ZERO_YIELD_STREAK] 3 runs", false, ["Ingest ran with 0 articles"]],
    ["ALERT[STALLED]\nALERT[ZERO_YIELD_STREAK]", false, ["Ingest ran with 0 articles"]],
    ["ALERT[STALLED]", true, ["Actions schedule (primary run missing)", "Vercel cron (ingest missing)"]],
    ["OK: last ingestion run 3h ago", false, []],
  ])("%j primaryMissing=%s", (checkOutput, primaryMissing, layers) => {
    expect(failedLayers({ checkOutput, primaryMissing })).toEqual(layers);
  });

  it("names missed days as an Actions schedule failure", () => {
    expect(failedLayers({ missedDays: ["2026-12-01"] })).toEqual(["Actions schedule (no scheduled run on 2026-12-01)"]);
  });
});

describe("CLI path with a stub fetch (#516)", () => {
  const env = {
    EVENT_NAME: "schedule",
    EVENT_SCHEDULE: "23 12 * * *",
    BACKUP_CRON: "23 12 * * *",
    GITHUB_TOKEN: "t",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_RUN_ID: String(CURRENT),
    WORKFLOW_FILE: "cron-gap-detector.yml",
  };
  const ok = (runs: Run[]) => vi.fn().mockResolvedValue({ ok: true, json: async () => ({ workflow_runs: runs }) });

  it("queries this workflow's schedule runs over the lookback with the token", async () => {
    const fetchImpl = ok([]);
    await runGuard(env, { now: NOW, fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      "https://api.github.com/repos/o/r/actions/workflows/cron-gap-detector.yml/runs?event=schedule&per_page=100&created=%3E%3D2026-11-25"
    );
    expect(init.headers.Authorization).toBe("Bearer t");
  });

  it("skips after a successful primary and writes run_check=false", async () => {
    const d = await runGuard(env, { now: NOW, fetchImpl: ok([...history(), run(200, "2026-12-02T09:03:00Z")]) });
    expect(outputLines(d)).toEqual(["run_check=false", "primary_missing=false", "missed_days=", "audit=skipped"]);
  });

  it.each([
    ["a 403", vi.fn().mockResolvedValue({ ok: false, status: 403 })],
    ["a thrown fetch", vi.fn().mockRejectedValue(new Error("network down"))],
    ["a body without workflow_runs", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ message: "x" }) })],
  ])("writes run_check=true on %s", async (_label, fetchImpl) => {
    const d = await runGuard(env, { now: NOW, fetchImpl });
    expect(outputLines(d)[0]).toBe("run_check=true");
  });

  it("writes run_check=true with no token and never calls fetch", async () => {
    const fetchImpl = vi.fn();
    const d = await runGuard({ ...env, GITHUB_TOKEN: "" }, { now: NOW, fetchImpl });
    expect(d.runCheck).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never puts the token in an error", async () => {
    const r = await listScheduledRuns({
      apiUrl: "https://api.github.com",
      repository: "o/r",
      workflowFile: "w.yml",
      token: "secret-token-value",
      sinceDay: "2026-11-25",
      fetchImpl: vi.fn().mockResolvedValue({ ok: false, status: 401 }),
    });
    expect(r).toEqual({ runs: null, error: "HTTP 401" });
  });
});

describe("workflow wiring (#516)", () => {
  const load = (file: string) =>
    parse(readFileSync(join(process.cwd(), ".github/workflows", file), "utf8")) as {
      on: { schedule: { cron: string }[]; workflow_dispatch: { inputs: Record<string, unknown> } };
      env: Record<string, string>;
      jobs: Record<string, { needs?: string; if?: string; permissions?: unknown; outputs?: Record<string, string>; steps?: { id?: string; env?: Record<string, string>; run?: string; "continue-on-error"?: boolean }[] }>;
    };

  describe.each([
    ["cron-gap-detector.yml", ["check-ingestion-gap", "check-weekly-digest-gap", "check-crawl-spend"]],
    ["live-site-check.yml", ["live-site-check"]],
  ])("%s", (file, checkJobs) => {
    const wf = load(file);
    const raw = readFileSync(join(process.cwd(), ".github/workflows", file), "utf8");

    it("has a primary and a backup schedule, and BACKUP_CRON names the backup", () => {
      const crons = wf.on.schedule.map((s) => s.cron);
      expect(crons).toHaveLength(2);
      expect(crons[1]).toBe(wf.env.BACKUP_CRON);
      expect(crons[0]).not.toBe(crons[1]);
      expect(wf.on.workflow_dispatch.inputs).toHaveProperty("simulate_backup");
    });

    it("runs the guard with GITHUB_TOKEN and least privilege, and never fails the guard job", () => {
      const guard = wf.jobs["schedule-guard"];
      expect(guard.permissions).toEqual({ actions: "read", contents: "read" });
      const step = guard.steps?.find((s) => s.id === "guard");
      expect(step?.run).toBe("node scripts/check-schedule-guard.mjs");
      expect(step?.["continue-on-error"]).toBe(true);
      expect(step?.env).toMatchObject({ GITHUB_TOKEN: "${{ github.token }}", WORKFLOW_FILE: file });
      expect(JSON.stringify(guard)).not.toContain("secrets.");
    });

    it("gates every check job fail-open: only run_check == 'false' skips", () => {
      for (const job of checkJobs) {
        const j = wf.jobs[job];
        expect(j.needs, job).toBe("schedule-guard");
        expect(j.if, job).toContain("!cancelled()");
        expect(j.if, job).toContain("needs.schedule-guard.outputs.run_check != 'false'");
        expect(j.if, job).not.toMatch(/run_check == 'true'/);
      }
    });

    it("fails a separate job red, naming the Actions schedule, on a missed day", () => {
      const missed = wf.jobs["schedule-missed"];
      expect(missed.needs).toBe("schedule-guard");
      expect(missed.if).toBe("${{ needs.schedule-guard.outputs.missed_days != '' }}");
      expect(missed.steps?.[0].run).toContain("Failed layer: Actions schedule");
      expect(missed.steps?.[0].run).toContain("exit 1");
      expect(checkJobs.every((j) => wf.jobs[j].needs !== "schedule-missed")).toBe(true);
    });

    it("keeps workflow inputs out of run scripts", () => {
      expect(raw).not.toMatch(/run: .*inputs\.simulate_backup/);
    });
  });

  it("schedules the gap-detector backup before 14:00 UTC", () => {
    const [minute, hour] = load("cron-gap-detector.yml").env.BACKUP_CRON.split(" ").map(Number);
    expect(hour * 60 + minute).toBeLessThan(14 * 60);
    expect(hour * 60 + minute).toBeGreaterThan(9 * 60);
  });

  it("names the failed layer in the ingestion-alert issue text", () => {
    const raw = readFileSync(join(process.cwd(), ".github/workflows/cron-gap-detector.yml"), "utf8");
    expect(raw.match(/\*\*Failed layer:\*\* \$\{failedLayer\}/g)).toHaveLength(2);
    expect(raw).toContain("PRIMARY_MISSING: ${{ needs.schedule-guard.outputs.primary_missing }}");
  });
});
