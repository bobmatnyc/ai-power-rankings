/**
 * #95: transient PyPI/pypistats failures are retried; a failed GitHub token check says why.
 *
 * Why: the 2026-12-02 check-metrics-history run failed. The pypi shards recorded 17 of 24
 *   eligible tools (floor 90%) because 9 tools hit one non-404 error (timeouts or 429s
 *   suspected) and were failed on the first attempt. Every github shard died at
 *   `adapter.init()` with "GitHub token verification failed" and no status code.
 * What: drives the real pypi and github adapters through `runMetricsShard()` with `fetch`
 *   stubbed (the only mock) and an in-memory store. PyPI: 429/5xx/timeout are retried up
 *   to 3 attempts with 500 ms, 1000 ms backoff; `Retry-After` is honoured up to 60 s (#612: above
 *   that, no early retry); a 404
 *   and other 4xx are not retried; a retry that the shard deadline cuts short is
 *   `skipped_timeout`, never recorded. GitHub: a non-2xx `/rate_limit` puts the status and
 *   the rate-limit headers in the log and the ledger `error`; a thrown fetch puts the
 *   error class and message there; the token never appears in either.
 *   The policy numbers are written out here, not imported, so the file runs against the
 *   pre-fix code and fails per test.
 * Test: `npx vitest run tests/unit/metrics-transient-retry-95.test.ts`. No network, no database.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubMetricsCollector } from "../../lib/metrics-collectors/github";
import { type CollectorPart, type CollectorTool, createCollectorAdapter } from "../../lib/metrics-collectors/registry";
import {
  type HistoryRow,
  type MetricsHistoryStore,
  runMetricsShard,
  type ShardOutcome,
  type ShardResult,
} from "../../lib/metrics-history/collect-shard";

const DAY = Date.UTC(2026, 11, 2, 1, 30, 0);
const MAX_ATTEMPTS = 3;
// #612: raised from 5 s; a longer Retry-After is no longer cut short.
const RETRY_AFTER_CAP_MS = 60_000;
const FAKE_TOKEN = "fake-test-token-not-a-secret-95";

/** Aider maps to the known package aider-chat, so each test is one package + one stats call. */
const AIDER: CollectorTool = { id: "id-aider", slug: "aider", name: "Aider", data: {} };
const PACKAGE = { info: { name: "aider-chat", version: "1.0.0", summary: "AI pair programming in your terminal" } };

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

function run(
  part: CollectorPart,
  tools: CollectorTool[],
  env: Record<string, string | undefined> = {},
  deadlineMs?: number
): { store: MemoryStore; outcome: Promise<ShardOutcome> } {
  const store = new MemoryStore(tools);
  const outcome = runMetricsShard(
    { part, shard: 0, of: 1 },
    { store, createAdapter: (signal) => createCollectorAdapter(part, { signal, env }), deadlineMs }
  );
  return { store, outcome };
}

/** Runs the fake clock in 100 ms steps until the shard settles. */
async function settle(outcome: Promise<ShardOutcome>): Promise<ShardOutcome> {
  let settled = false;
  void outcome.finally(() => {
    settled = true;
  });
  for (let step = 0; step < 3_000 && !settled; step++) await vi.advanceTimersByTimeAsync(100);
  expect(settled).toBe(true);
  return outcome;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const status = (code: number, headers: Record<string, string> = {}) =>
  new Response("error", { status: code, statusText: `status ${code}`, headers });

/**
 * Stubs fetch. `pypi` answers the n-th pypi.org call (0-based); pypistats answers `stats`.
 * Returns the URL log.
 */
function stubPyPI(pypi: (n: number) => Response | Promise<Response>, stats: (n: number) => Response | Promise<Response> = () => json({ data: { last_month: 4321 } })): string[] {
  const urls: string[] = [];
  let pypiCalls = 0;
  let statsCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      urls.push(String(url));
      return String(url).includes("pypistats") ? stats(statsCalls++) : pypi(pypiCalls++);
    })
  );
  return urls;
}

const pypiCalls = (urls: string[]) => urls.filter((u) => u.startsWith("https://pypi.org/")).length;
const statsCalls = (urls: string[]) => urls.filter((u) => u.includes("pypistats")).length;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#95 pypi retries a transient failure with backoff", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: DAY });
  });

  it("one PyPI 429 then success: the tool is recorded", async () => {
    const urls = stubPyPI((n) => (n === 0 ? status(429) : json(PACKAGE)));
    const { store, outcome } = run("pypi", [AIDER]);
    const { result } = await settle(outcome);
    expect(result.counts).toMatchObject({ attempted: 1, recorded: 1, failed: 0, skipped_timeout: 0 });
    expect(result.status).toBe("ok");
    expect(pypiCalls(urls)).toBe(2);
    expect(store.rows[0]?.metrics["pypi"]?.["downloads_last_month"]?.value).toBe(4321);
  });

  it("one pypistats 503 then success: the tool is recorded with its downloads", async () => {
    const urls = stubPyPI(
      () => json(PACKAGE),
      (n) => (n === 0 ? status(503) : json({ data: { last_month: 99 } }))
    );
    const { store, outcome } = run("pypi", [AIDER]);
    const { result } = await settle(outcome);
    expect(result.counts).toMatchObject({ recorded: 1, failed: 0 });
    expect(statsCalls(urls)).toBe(2);
    expect(store.rows[0]?.metrics["pypi"]?.["downloads_last_month"]?.value).toBe(99);
  });

  it("a timeout on every attempt: the tool is failed after the retry cap, not recorded", async () => {
    const urls = stubPyPI(() => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    const { store, outcome } = run("pypi", [AIDER]);
    const { result } = await settle(outcome);
    expect(result.counts).toMatchObject({ attempted: 1, recorded: 0, not_found: 0, failed: 1, skipped_timeout: 0 });
    expect(result.status).toBe("partial");
    expect(pypiCalls(urls)).toBe(MAX_ATTEMPTS);
    expect(store.rows).toHaveLength(0);
  });

  it("a 404 is not_found after exactly one call, with no retry", async () => {
    const urls = stubPyPI(() => status(404));
    const { result } = await settle(run("pypi", [AIDER]).outcome);
    expect(result.counts).toMatchObject({ recorded: 0, not_found: 1, failed: 0 });
    expect(urls).toHaveLength(1);
  });

  it("a 403 is not retried: one call, the tool is failed", async () => {
    const urls = stubPyPI(() => status(403));
    const { result } = await settle(run("pypi", [AIDER]).outcome);
    expect(result.counts).toMatchObject({ recorded: 0, failed: 1 });
    expect(urls).toHaveLength(1);
  });

  it("Retry-After is honoured: the retry waits the stated 3 s, no less", async () => {
    const urls = stubPyPI((n) => (n === 0 ? status(429, { "retry-after": "3" }) : json(PACKAGE)));
    const { outcome } = run("pypi", [AIDER]);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(pypiCalls(urls)).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(pypiCalls(urls)).toBe(2);
    expect((await settle(outcome)).result.counts.recorded).toBe(1);
  });

  // #612: the cap cut a longer Retry-After short and retried before the server allowed it.
  it("Retry-After above the 60 s cap is not retried early: one call, the tool is failed with its 429", async () => {
    const urls = stubPyPI((n) => (n === 0 ? status(429, { "retry-after": "120" }) : json(PACKAGE)));
    const { result } = await settle(run("pypi", [AIDER]).outcome);
    expect(pypiCalls(urls)).toBe(1);
    expect(result.counts).toMatchObject({ recorded: 0, failed: 1 });
    expect(result.error).toContain("HTTP 429=1");
  });

  it("Retry-After at the 60 s cap is waited out in full, no less", async () => {
    const urls = stubPyPI((n) => (n === 0 ? status(429, { "retry-after": String(RETRY_AFTER_CAP_MS / 1000) }) : json(PACKAGE)));
    const { outcome } = run("pypi", [AIDER]);
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_CAP_MS - 100);
    expect(pypiCalls(urls)).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(pypiCalls(urls)).toBe(2);
    expect((await settle(outcome)).result.counts.recorded).toBe(1);
  });

  it("a retry the shard deadline cuts short is skipped_timeout: no retry after the deadline, no row", async () => {
    const urls = stubPyPI(() => status(503, { "retry-after": "5" }));
    const { store, outcome } = run("pypi", [AIDER], {}, 2_000);
    const { result } = await settle(outcome);
    expect(result.counts).toMatchObject({ attempted: 1, recorded: 0, not_found: 0, failed: 0, skipped_timeout: 1 });
    expect(result.status).toBe("partial");
    expect(pypiCalls(urls)).toBe(1);
    expect(store.rows).toHaveLength(0);
    expect(result.finishedAt.getTime() - result.startedAt.getTime()).toBeLessThanOrEqual(2_000);
  });
});

describe("#95 a failed GitHub token check records why, without the token", () => {
  const TOOL: CollectorTool = { id: "id-alpha", slug: "alpha", name: "alpha", data: { github_url: "https://github.com/org/alpha" } };

  function logged(): string {
    const error = vi.mocked(console.error).mock.calls;
    const log = vi.mocked(console.log).mock.calls;
    return [...error, ...log].map((args) => args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(" ")).join("\n");
  }

  it("a 401 from /rate_limit: the log and the ledger error carry the status and rate-limit headers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({ message: "Bad credentials" }, 401, {
          "x-ratelimit-limit": "60",
          "x-ratelimit-remaining": "57",
          "x-ratelimit-reset": "1796180400",
          "x-ratelimit-resource": "core",
          "x-github-request-id": "C0DE:95:AB12",
        })
      )
    );
    const { store, outcome } = run("github", [TOOL], { METRICS_GITHUB_TOKEN: FAKE_TOKEN });
    const { result } = await outcome;

    expect(result.status).toBe("failed");
    expect(store.runs[0]?.error).toBe(result.error);
    for (const text of [result.error ?? "", logged()]) {
      expect(text).toContain("401");
      expect(text).toContain("x-ratelimit-limit=60");
      expect(text).toContain("x-ratelimit-remaining=57");
      expect(text).toContain("x-ratelimit-reset=1796180400");
      expect(text).toContain("x-ratelimit-resource=core");
      expect(text).toContain("x-github-request-id=C0DE:95:AB12");
      expect(text).not.toContain(FAKE_TOKEN);
      expect(text).not.toContain("Bearer");
    }
  });

  /** Runs the check twice: on the collector (`verifyFailure`) and through the shard (the registry init error). */
  async function verifyAndInit(): Promise<string[]> {
    const collector = new GitHubMetricsCollector(FAKE_TOKEN);
    expect(await collector.verifyToken()).toBe(false);
    const { result } = await run("github", [TOOL], { METRICS_GITHUB_TOKEN: FAKE_TOKEN }).outcome;
    expect(result.status).toBe("failed");
    return [collector.verifyFailure ?? "", result.error ?? ""];
  }

  it("a thrown fetch whose message echoes the token: verifyFailure and the init error are redacted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError(`request failed for token ${FAKE_TOKEN}`);
      })
    );
    for (const text of await verifyAndInit()) {
      expect(text).toContain("[redacted]");
      expect(text).not.toContain(FAKE_TOKEN);
    }
  });

  it("a non-2xx whose statusText echoes the token: verifyFailure and the init error are redacted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("denied", { status: 401, statusText: `Unauthorized ${FAKE_TOKEN}` }))
    );
    for (const text of await verifyAndInit()) {
      expect(text).toContain("401");
      expect(text).toContain("[redacted]");
      expect(text).not.toContain(FAKE_TOKEN);
    }
  });

  it("a thrown fetch: the log and the ledger error carry the error class and message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      })
    );
    const { result } = await run("github", [TOOL], { METRICS_GITHUB_TOKEN: FAKE_TOKEN }).outcome;

    expect(result.status).toBe("failed");
    for (const text of [result.error ?? "", logged()]) {
      expect(text).toContain("TypeError");
      expect(text).toContain("fetch failed");
      expect(text).not.toContain(FAKE_TOKEN);
    }
  });
});
