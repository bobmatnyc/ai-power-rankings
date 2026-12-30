/**
 * Guards on the manual metrics-collection workflow (#95, #455).
 *
 * Why: `.github/workflows/collect-metrics-dispatch.yml` calls the production
 * collect-metrics route 16 times with CRON_SECRET from a public repository. A
 * schedule trigger, a missing confirm guard, a secret in `run:` text, a shard
 * list that drifts from vercel.json or a tool name in the log would each cause
 * an unwanted collection or a leak.
 * What: reads the workflow as text and checks the trigger, confirm guard,
 * permissions, concurrency, timeouts and secret handling. It extracts the
 * collect step's `run:` script and runs it under bash with a stub `curl` first
 * on PATH: 16 serial calls, exactly the vercel.json collect-metrics paths, the
 * header on stdin only, a failed shard does not stop the rest and fails the job,
 * and the log carries no response body.
 * Test: `npx vitest run tests/unit/collect-metrics-dispatch-workflow-95.test.ts`.
 * Needs `bash` and `jq` on PATH.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const WORKFLOW = join(process.cwd(), ".github/workflows/collect-metrics-dispatch.yml");
const text = readFileSync(WORKFLOW, "utf8");
const codeLines = text.split("\n").filter((line) => !/^\s*#/.test(line));
const code = codeLines.join("\n");

const vercel = JSON.parse(readFileSync(join(process.cwd(), "vercel.json"), "utf8")) as {
  crons: { path: string }[];
};
const expectedPaths = vercel.crons
  .map((c) => c.path)
  .filter((p) => p.startsWith("/api/cron/collect-metrics?"));

/** The `run: |` script of the step with this name. */
function stepScript(name: string): string {
  const start = codeLines.findIndex((l) => l.includes(`- name: ${name}`));
  expect(start, `step ${name}`).toBeGreaterThanOrEqual(0);
  const runIdx = codeLines.findIndex((l, i) => i > start && /^\s+run: \|\s*$/.test(l));
  const indent = codeLines[runIdx].search(/\S/) + 2;
  const out: string[] = [];
  for (const line of codeLines.slice(runIdx + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    out.push(line.slice(indent));
  }
  return out.join("\n");
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  stdout: string;
  summary: string;
  calls: string[];
  stdinSeen: string[];
}

/** Runs the collect step with a stub curl; `failOn` lists "part:shard" that answer 500. */
function runCollect(opts: { base?: string; secret?: string; failOn?: string[] } = {}): Run {
  const dir = mkdtempSync(join(tmpdir(), "cmd95-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  writeFileSync(join(dir, "script.sh"), stepScript("Collect (GET /api/cron/collect-metrics, serial)"));
  writeFileSync(join(dir, "vercel.json"), JSON.stringify(vercel));
  const stub = [
    "#!/usr/bin/env bash",
    'out=""; url=""; hdr=0',
    'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; --header) hdr=1; shift 2;; -w|--max-time|--proto|--retry) shift 2;; -*) shift;; *) url="$1"; shift;; esac; done',
    `echo "$url" >> "${dir}/calls.log"`,
    `[ "$hdr" = 1 ] && cat >> "${dir}/stdin.log"`,
    'part=$(echo "$url" | sed -E "s/.*part=([a-z]+).*/\\1/"); shard=$(echo "$url" | sed -E "s/.*shard=([0-9]+).*/\\1/")',
    `fail="${(opts.failOn ?? []).join(" ")}"`,
    'if [[ " $fail " == *" $part:$shard "* ]]; then',
    '  echo \'{"success":false,"status":"partial","error":"SECRET-TOOL-NAME"}\' > "$out"; printf 500',
    "else",
    '  echo \'{"success":true,"status":"ok","collected_date":"2026-12-01","tool":"SECRET-TOOL-NAME"}\' > "$out"; printf 200',
    "fi",
  ].join("\n");
  mkdirSync(bin);
  writeFileSync(join(bin, "curl"), stub);
  chmodSync(join(bin, "curl"), 0o755);
  const res = spawnSync("bash", [join(dir, "script.sh")], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      PRODUCTION_BASE_URL: opts.base ?? "https://aipowerranking.com",
      SHARD_TIMEOUT_SECONDS: "330",
      CRON_SECRET: opts.secret ?? "dummy-secret-value",
    },
  });
  const read = (f: string): string => {
    try {
      return readFileSync(join(dir, f), "utf8");
    } catch {
      return "";
    }
  };
  return {
    code: res.status,
    stdout: res.stdout + res.stderr,
    summary: read("summary.md"),
    calls: read("calls.log").split("\n").filter(Boolean),
    stdinSeen: read("stdin.log").split("\n").filter(Boolean),
  };
}

describe("collect-metrics-dispatch workflow (#95)", () => {
  it("is triggered by workflow_dispatch only, with a required confirm input", () => {
    const start = codeLines.findIndex((l) => /^on:\s*$/.test(l));
    const rest = codeLines.slice(start + 1);
    const end = rest.findIndex((l) => /^\S/.test(l));
    const block = (end === -1 ? rest : rest.slice(0, end)).filter((l) => /^ {2}\S/.test(l));
    expect(block.map((l) => l.trim())).toEqual(["workflow_dispatch:"]);
    expect(code).not.toMatch(/\bschedule:|\bpush:|\bpull_request/);
    expect(code).toMatch(/confirm:\n\s+description:.*\n\s+type: string\n\s+required: true/);
  });

  it("stops on a wrong confirm before any request", () => {
    const script = stepScript("Require confirmation");
    expect(script).toContain('[ "$CONFIRM" != "collect-metrics" ]');
    const run = (confirm: string): number | null =>
      spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH, CONFIRM: confirm } }).status;
    expect(run("yes")).toBe(1);
    expect(run("")).toBe(1);
    expect(run("collect-metrics")).toBe(0);
    const names = [...code.matchAll(/^\s+- name: (.*)$/gm)].map((m) => m[1]);
    expect(names[0]).toBe("Require confirmation");
  });

  it("has read-only permissions, a queueing concurrency group and sized timeouts", () => {
    expect(code).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(code).toMatch(/^concurrency:\n {2}group: collect-metrics-dispatch\n {2}cancel-in-progress: false$/m);
    expect(code).toMatch(/SHARD_TIMEOUT_SECONDS: '330'/);
    const minutes = Number(/timeout-minutes: (\d+)/.exec(code)?.[1]);
    expect(minutes).toBeGreaterThanOrEqual(Math.ceil((16 * 330) / 60) + 10);
    expect(code).toMatch(/PRODUCTION_BASE_URL: \$\{\{ vars\.PRODUCTION_BASE_URL \|\| 'https:\/\/aipowerranking\.com' \}\}/);
  });

  it("uses the secret only as an env value, sent through --header @-", () => {
    const uses = code.split("\n").filter((l) => l.includes("secrets."));
    expect(uses).toEqual(["          CRON_SECRET: ${{ secrets.CRON_SECRET }}"]);
    const script = stepScript("Collect (GET /api/cron/collect-metrics, serial)");
    expect(script).not.toContain("${{");
    expect(script).toContain("--header @-");
    expect(script).toContain("--proto '=https'");
    expect(script).toContain("--retry 0");
    expect(script).not.toMatch(/set -[a-z]*x/);
    expect(script).not.toMatch(/curl[^\n]*(-v|--verbose)/);
    expect(script).not.toMatch(/-H\s|--header\s+["']?Authorization/);
  });

  it("calls exactly the vercel.json collect-metrics crons, serially", () => {
    expect(expectedPaths).toHaveLength(16);
    const count = (part: string): number => expectedPaths.filter((p) => p.includes(`part=${part}&`)).length;
    expect([count("pypi"), count("npm"), count("vscode"), count("github")]).toEqual([2, 4, 4, 6]);
    const r = runCollect();
    expect(r.code).toBe(0);
    expect(r.calls).toEqual(expectedPaths.map((p) => `https://aipowerranking.com${p}`));
    expect(r.stdinSeen).toEqual(Array(16).fill("Authorization: Bearer dummy-secret-value"));
    expect(code).not.toMatch(/&\s*$/m);
  });

  it("runs the remaining shards after a failure, then fails the job", () => {
    const r = runCollect({ failOn: ["npm:1"] });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(16);
    expect(r.summary).toContain("part=npm shard=1 http=500 status=partial FAILED");
    expect(r.summary).toContain("ok 15 / failed 1");
  });

  it("prints only part, shard, status and the date; never a body or the secret", () => {
    const r = runCollect({ failOn: ["pypi:0"] });
    const all = r.stdout + r.summary;
    expect(all).not.toContain("SECRET-TOOL-NAME");
    expect(all).not.toContain("dummy-secret-value");
    expect(r.summary).toContain("part=pypi shard=1 http=200 status=ok");
    expect(r.summary).toContain("ok 15 / failed 1");
    expect(r.summary).toContain("Collected date (UTC): 2026-12-01");
    expect(r.summary).toContain("-f date=2026-12-01");
  });

  it("sends nothing to another origin or without a secret", () => {
    for (const r of [runCollect({ base: "https://evil.example" }), runCollect({ secret: "" })]) {
      expect(r.code).toBe(1);
      expect(r.calls).toHaveLength(0);
    }
  });
});
