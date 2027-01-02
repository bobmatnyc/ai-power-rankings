/**
 * #612: a pypistats.org 429 is waited out, and one failed tool does not make the shard a 500.
 *
 * Why: on 2027-01-01 both scheduled pypi shards answered HTTP 500. A pypistats 429 with
 *   `Retry-After: 0` or `1` used all three attempts in about 2 s, a longer `Retry-After` was cut
 *   to 5 s, the failed tool turned the shard `partial`, the route answered 500, and no log named
 *   the tool or the status.
 * What: drives the real pypi adapter through `runMetricsShard()` on a fake clock with `fetch`
 *   stubbed, and the real GET handler over a recording `drizzle-orm/pg-proxy` database with a
 *   mocked adapter. It uses only interfaces that exist before #612, so it runs against the
 *   pre-fix code and fails per case there.
 * Test: `npx vitest run tests/unit/pypi-rate-limit-612.test.ts`. No network, no database.
 */

import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), createAdapter: vi.fn() }));
vi.mock("../../lib/db/connection", () => ({ getDb: mocks.getDb }));
vi.mock("../../lib/metrics-collectors/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/metrics-collectors/registry")>()),
  createCollectorAdapter: mocks.createAdapter,
}));

import { GET } from "../../app/api/cron/collect-metrics/route";
import { loggers } from "../../lib/logger";
import { SHARD_COUNTS } from "../../lib/metrics-collectors/registry";
import { renderMetricsHistoryReport } from "../../lib/metrics-history/check-report";
import type { CollectorTool } from "../../lib/metrics-collectors/registry";
import { type HistoryRow, type MetricsHistoryStore, runMetricsShard, type ShardOutcome, type ShardResult } from "../../lib/metrics-history/collect-shard";

const actual = await vi.importActual<typeof import("../../lib/metrics-collectors/registry")>("../../lib/metrics-collectors/registry");

class MemoryStore implements MetricsHistoryStore {
  rows: HistoryRow[] = [];
  runs: ShardResult[] = [];
  constructor(private tools: CollectorTool[]) {}
  async listTools() {
    return this.tools;
  }
  async upsertMetrics(row: HistoryRow) {
    this.rows.push(row);
  }
  async recordRun(result: ShardResult) {
    this.runs.push(result);
  }
}

// Aider maps to the known PyPI package aider-chat: one package call, one pypistats call.
const AIDER: CollectorTool = { id: "id-aider", slug: "aider", name: "Aider", data: {} };
const PACKAGE = { info: { name: "aider-chat", version: "1.0.0", summary: "AI pair programming in your terminal" } };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** pypistats answers 429 (with `retryAfter` seconds) until `clearsAfterMs` past its first call, then 200. */
function stubRateLimit(retryAfter: string, clearsAfterMs: number): number[] {
  const statsAt: number[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (!String(url).includes("pypistats")) return json(PACKAGE);
      statsAt.push(Date.now());
      return Date.now() - statsAt[0]! < clearsAfterMs
        ? json({ error: "rate limited" }, 429, { "retry-after": retryAfter })
        : json({ data: { last_month: 4321 } });
    })
  );
  return statsAt;
}

async function runPyPI(tools: CollectorTool[]): Promise<{ outcome: ShardOutcome; store: MemoryStore }> {
  const store = new MemoryStore(tools);
  let done = false;
  const pending = runMetricsShard(
    { part: "pypi", shard: 0, of: 1 },
    { store, createAdapter: (signal) => actual.createCollectorAdapter("pypi", { signal, env: {} }) }
  ).finally(() => {
    done = true;
  });
  for (let step = 0; step < 3_000 && !done; step++) await vi.advanceTimersByTimeAsync(100);
  expect(done).toBe(true);
  return { outcome: await pending, store };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#612 a pypistats 429 is retried no sooner than asked", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2027, 1, 1, 1, 10, 0) });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("Retry-After 1 on a limit that clears in 4 s: backs off past it and records the tool", async () => {
    const statsAt = stubRateLimit("1", 4_000);
    const { outcome, store } = await runPyPI([AIDER]);
    expect(outcome.result.counts).toMatchObject({ recorded: 1, failed: 0 });
    expect(store.rows[0]?.metrics["pypi"]?.["downloads_last_month"]?.value).toBe(4321);
    expect(statsAt[1]! - statsAt[0]!).toBeGreaterThanOrEqual(4_000);
  });

  it("Retry-After 30 is waited out in full, not cut to 5 s, and the tool is recorded", async () => {
    const statsAt = stubRateLimit("30", 30_000);
    const { outcome } = await runPyPI([AIDER]);
    expect(outcome.result.counts).toMatchObject({ recorded: 1, failed: 0 });
    expect(statsAt).toHaveLength(2);
    expect(statsAt[1]! - statsAt[0]!).toBeGreaterThanOrEqual(30_000);
  });

  it("a tool that still fails is named with its HTTP status in the result; the ledger error has the count only", async () => {
    stubRateLimit("1", Number.POSITIVE_INFINITY);
    const { outcome, store } = await runPyPI([AIDER]);
    const failures = (outcome.result as ShardResult & { failures?: unknown }).failures;
    expect(failures).toEqual([expect.objectContaining({ slug: "aider", httpStatus: 429 })]);
    expect(outcome.result.error).toContain("failed tools: 1 (HTTP 429=1)");
    expect(store.runs[0]?.error).not.toContain("aider");
  });
});

// #612: criterion 5 keeps a tool-only partial shard at HTTP 200; ALERT_WEBHOOK_URL stays unset
// (owner ruling), so the partial ledger row and the daily check are the notice of the failed tool.
describe("#612 one failed tool: 200, the tool named and counted, a partial ledger row the daily check fails", () => {
  // These three slugs hash to github shard 5 of 6, as in metrics-collect-route-95.
  const TOOL_ROWS = [
    ["id-alpha", "alpha", "Alpha", {}],
    ["id-beta", "beta", "Beta", {}],
    ["id-chi", "chi", "Chi", {}],
  ];
  const SECRET = "fixture";
  const original = process.env["CRON_SECRET"];
  let logged: string[] = [];
  let ledgerStatus: unknown;

  const adapter = (failing: string[], message = "pypistats error: 429 Too Many Requests") => ({
    init: async () => {},
    collect: async (tool: CollectorTool) => {
      if (failing.includes(tool.slug)) throw new Error(message);
      return { kind: "found" as const, metrics: { stars: 5 } };
    },
    pause: async () => {},
  });

  const call = async () => {
    const response = await GET(
      new Request("https://aipowerranking.com/api/cron/collect-metrics?part=github&shard=5&of=6", {
        headers: { authorization: `Bearer ${SECRET}` },
      })
    );
    return { status: response.status, body: await response.json() };
  };

  beforeEach(() => {
    logged = [];
    process.env["CRON_SECRET"] = SECRET;
    ledgerStatus = undefined;
    mocks.getDb.mockReset().mockImplementation(() =>
      drizzle(async (text: string, params: unknown[]) => {
        // The ledger upsert binds status among its parameters; record which one it wrote.
        if (/^insert into "metrics_collection_runs"/i.test(text)) ledgerStatus = params.find((p) => ["ok", "partial", "failed"].includes(String(p)));
        return { rows: /^select .* from "tools"/i.test(text) ? TOOL_ROWS : [] };
      })
    );
    // The route's log is `loggers.api`; record each call as it would be serialised.
    for (const method of ["info", "warn", "error"] as const) {
      vi.spyOn(loggers.api, method).mockImplementation((msg: string, ...args: unknown[]) => {
        logged.push(`${msg} ${JSON.stringify(args)}`);
      });
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
  });

  afterEach(() => {
    if (original === undefined) delete process.env["CRON_SECRET"];
    else process.env["CRON_SECRET"] = original;
  });

  it("one 429 tool among recorded ones: 200, tool and count in body and log, partial ledger row, check exits 3", async () => {
    mocks.createAdapter.mockImplementation(() => adapter(["beta"]));
    const { status, body } = await call();
    // (a) one failed tool does not turn the shard into a 500.
    expect(status).toBe(200);
    // (b) the body names the failed tool with its status and gives the count.
    expect(body).toMatchObject({ success: true, status: "partial", counts: { recorded: 2, failed: 1 } });
    expect(body.failed_tools).toHaveLength(1);
    // (c) the ledger row stays partial.
    expect(ledgerStatus).toBe("partial");
    // (d) check-metrics-history.yml exits 3 on any shard whose ledger status is not ok.
    const ledger = Object.entries(SHARD_COUNTS).flatMap(([collector, of]) =>
      Array.from({ length: of }, (_, shard) => ({
        collector,
        shard,
        shard_count: of,
        status: collector === "github" && shard === 5 ? String(ledgerStatus) : "ok",
        attempted: 3,
        recorded: 3,
        flagged: 0,
        not_found: 0,
        failed: 0,
        skipped_timeout: 0,
      }))
    );
    const check = renderMetricsHistoryReport({
      date: "2027-02-01",
      rowsPerDate: [{ collected_date: "2027-02-01", rows: 3 }],
      ledger,
      coverage: { tools: 3, rows: 3 },
      previousDate: null,
      flat: [],
      partCoverage: [],
    });
    expect(check.exitCode).toBe(3);
    expect(check.report).toContain("github 5/6: partial");
    // (b) and the log names the tool with its status and the count.
    expect(body.failed_tools).toEqual([expect.objectContaining({ slug: "beta", httpStatus: 429 })]);
    const line = logged.find((l) => l.includes("failed") && l.includes("beta"));
    expect(line).toBeDefined();
    expect(line).toContain("429");
    expect(line).toMatch(/"failedCount":1/);
  });

  it("failures that outnumber the recorded tools still answer 500", async () => {
    mocks.createAdapter.mockImplementation(() => adapter(["alpha", "beta"]));
    expect((await call()).status).toBe(500);
  });

  it("a token-shaped string in a failure never reaches the body or the log", async () => {
    const token = `ghp_${"A".repeat(36)}`;
    mocks.createAdapter.mockImplementation(() => adapter(["beta"], `GitHub API error: 403 Forbidden for ${token}`));
    const { body } = await call();
    expect(body.failed_tools).toEqual([expect.objectContaining({ slug: "beta", httpStatus: 403 })]);
    expect(JSON.stringify(body)).not.toContain(token);
    expect(logged.join("\n")).not.toContain(token);
  });
});

