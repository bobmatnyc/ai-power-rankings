/**
 * #95: a failed collector request is recorded as failed, never as 0 and never as "not found".
 *
 * Why: the 2026-12-30 collection reported all 16 shards ok while npm downloads fell to 0 for
 *   tools whose downloads request had failed, and a failed search or lookup read as `not_found`.
 *   The first publish that scores from collected history would have used those zeros.
 * What: drives the real npm, vscode, pypi and github adapters through `runMetricsShard()` with
 *   `fetch` stubbed (the only mock), a fake clock and an in-memory store; then folds the stored
 *   rows and publishes through `regenerateRankings()` to show which figure scoring uses.
 *   #610: collectors use only the package the allow-list approves, so the search and guessed-name
 *   arms now prove that an unlisted tool sends no request; fixtures name listed packages.
 * Test: `npx vitest run tests/unit/metrics-failed-not-zero-95.test.ts`. No network, no database.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CollectorPart, type CollectorTool, createCollectorAdapter } from "../../lib/metrics-collectors/registry";
import { type PackageAllowList, parsePackageAllowList } from "../../lib/metrics-collectors/package-allowlist";
import { type HistoryRow, type MetricsHistoryStore, runMetricsShard, type ShardResult } from "../../lib/metrics-history/collect-shard";
import { assessLedgerShards, assessMetricsFreshness, foldHistoryRows, type MetricsHistoryRow } from "../../lib/metrics-history/point-in-time";
import { type RankingEntry, type RankingSourceTool, regenerateRankings } from "../../lib/services/ranking-generation.service";
import { healthyLedger } from "./helpers/collection-ledger";

const DAY = Date.UTC(2027, 0, 1, 2, 0, 0); // the npm cron slot of the 2027-01-01 run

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

type Reply = () => Response | Promise<Response>;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers });

/** Every way a request can fail to give an answer. */
const FAILURES: Array<[string, Reply]> = [
  ["429", () => json({}, 429)],
  ["503", () => json({}, 503)],
  ["403", () => json({}, 403)],
  ["timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
  ["network error", () => Promise.reject(new TypeError("fetch failed"))],
  ["unparseable body", () => new Response("<html>", { status: 200 })],
  ["incomplete body", () => json({})],
];

const tool = (slug: string, name = slug, data: unknown = {}): CollectorTool => ({ id: `id-${slug}`, slug, name, data });

/** Runs one shard on the fake clock until it settles. */
async function run(part: CollectorPart, tools: CollectorTool[], env: Record<string, string> = {}, allowList?: PackageAllowList) {
  const store = new MemoryStore(tools);
  let done = false;
  const outcome = runMetricsShard(
    { part, shard: 0, of: 1 },
    { store, createAdapter: (signal) => createCollectorAdapter(part, { signal, env, allowList }) }
  ).finally(() => {
    done = true;
  });
  for (let step = 0; step < 8_000 && !done; step++) await vi.advanceTimersByTimeAsync(100);
  expect(done).toBe(true);
  return { result: (await outcome).result, store };
}

/** Stubs fetch with a url -> reply route; returns the URL log. */
function stub(route: (url: string, init: RequestInit | undefined, seen: number) => Response | Promise<Response>): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const seen = urls.filter((u) => u === String(url)).length;
      urls.push(String(url));
      return route(String(url), init, seen);
    })
  );
  return urls;
}

const isMonth = (url: string) => url.includes("/last-month/");
const isWeek = (url: string) => url.includes("/last-week/");
const isSearch = (url: string) => url.includes("/-/v1/search");
const downloads = (n: number) => json({ downloads: n, start: "2026-12-01", end: "2026-12-30", package: "p" });
const npmDoc = (name: string, description = "AI coding agent") =>
  json({
    name,
    "dist-tags": { latest: "1.0.0" },
    versions: { "1.0.0": { description, license: "MIT" } },
    time: { "1.0.0": "2026-12-01T00:00:00.000Z" },
  });

/** npm answers for one package `name`; `over` replaces single endpoints. */
function npmRoute(name: string, over: { month?: Reply; week?: Reply; doc?: Reply; search?: Reply } = {}) {
  return (url: string) => {
    if (isMonth(url)) return over.month?.() ?? downloads(400);
    if (isWeek(url)) return over.week?.() ?? downloads(100);
    if (isSearch(url)) return over.search?.() ?? json({ objects: [] });
    if (over.doc) return over.doc();
    return url.endsWith(`/${encodeURIComponent(name)}`) ? npmDoc(name) : json({}, 404);
  };
}

const npmLeaves = (store: MemoryStore) => store.rows[0]?.metrics["npm"] ?? {};

/** #610: an allow-list approving npm package `slug` for each slug. */
const npmAllowList = (slugs: string[]): PackageAllowList =>
  parsePackageAllowList({ tools: Object.fromEntries(slugs.map((slug) => [slug, { npm: { package: slug }, vscode: { package: "none" } }])) });

beforeEach(() => {
  vi.useFakeTimers({ now: DAY });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#95 npm: a failed downloads request is never 0", () => {
  it.each(FAILURES)("month %s: no month figure, the other values kept, shard partial", async (_name, month) => {
    stub(npmRoute("greptile", { month }));
    const { result, store } = await run("npm", [tool("greptile")]);

    expect(npmLeaves(store)).not.toHaveProperty("downloads_last_month");
    expect(npmLeaves(store)["downloads_last_week"]?.value).toBe(100);
    expect(npmLeaves(store)["current_version"]?.value).toBe("1.0.0");
    expect(result.status).toBe("partial");
    expect(result.counts).toMatchObject({ attempted: 1, recorded: 1, flagged: 1, not_found: 0, failed: 0 });
    expect(result.error).toContain("downloads_last_month");
    expect(store.runs[0]).toMatchObject({ status: "partial", error: result.error });
    // The ledger is read in a public log: a count and a key, never a tool or package name.
    expect(result.error).not.toContain("greptile");
  });

  it.each(FAILURES)("week %s, month ok: one attempt, no week figure, flagged and in error, shard ok", async (_name, week) => {
    const urls = stub(npmRoute("greptile", { week }));
    const { result, store } = await run("npm", [tool("greptile")]);
    expect(urls.filter(isWeek)).toHaveLength(1);
    expect(npmLeaves(store)["downloads_last_month"]?.value).toBe(400);
    expect(npmLeaves(store)).not.toHaveProperty("downloads_last_week");
    expect(result).toMatchObject({ status: "ok", counts: { recorded: 1, flagged: 1, failed: 0 } });
    expect(result.error).toContain("npm.downloads_last_week=1");
    expect(store.runs[0]).toMatchObject({ status: "ok", error: result.error });
  });

  it("month and week 429: month gets 3 attempts, week 1, and the shard is partial", async () => {
    const urls = stub(npmRoute("greptile", { month: () => json({}, 429), week: () => json({}, 429) }));
    const { result, store } = await run("npm", [tool("greptile")]);
    expect(urls.filter(isMonth)).toHaveLength(3);
    expect(urls.filter(isWeek)).toHaveLength(1);
    expect(npmLeaves(store)).not.toHaveProperty("downloads_last_month");
    expect(npmLeaves(store)).not.toHaveProperty("downloads_last_week");
    expect(result).toMatchObject({ status: "partial", counts: { recorded: 1, flagged: 1 } });
    expect(result.error).toContain("npm.downloads_last_month=1, npm.downloads_last_week=1");
  });

  it("a downloads 404 for a package the registry has is no figure, not 0", async () => {
    const urls = stub(npmRoute("greptile", { month: () => json({ error: "package greptile not found" }, 404) }));
    const { result, store } = await run("npm", [tool("greptile")]);
    expect(npmLeaves(store)).not.toHaveProperty("downloads_last_month");
    expect(result.status).toBe("partial");
    expect(urls.filter(isMonth)).toHaveLength(1);
  });

  it("a real 0 stays 0 and the shard is ok", async () => {
    stub(npmRoute("greptile", { month: () => downloads(0), week: () => downloads(0) }));
    const { result, store } = await run("npm", [tool("greptile")]);
    expect(npmLeaves(store)["downloads_last_month"]?.value).toBe(0);
    expect(npmLeaves(store)["downloads_last_week"]?.value).toBe(0);
    expect(result).toMatchObject({ status: "ok", error: null, counts: { recorded: 1, flagged: 0 } });
  });
});

describe("#95 npm: a failed lookup is never not_found", () => {
  it.each(FAILURES)("package lookup %s: the tool is failed, no row, shard partial", async (_name, doc) => {
    stub(npmRoute("greptile", { doc }));
    const { result, store } = await run("npm", [tool("greptile")]);
    expect(result.counts).toMatchObject({ recorded: 0, not_found: 0, failed: 1 });
    expect(result.status).toBe("partial");
    expect(store.rows).toHaveLength(0);
  });

  // #610: the search no longer picks a package; a tool without an approved one sends no request.
  it.each(FAILURES)("search %s is never reached: an unlisted tool is not_found with no request", async (_name, search) => {
    const urls = stub(npmRoute("none", { search }));
    const { result, store } = await run("npm", [tool("unlisted-tool")]);
    expect(result.counts).toMatchObject({ recorded: 0, not_found: 1, failed: 0 });
    expect(urls).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it("every lookup 404 and an empty search is a real not_found, shard ok", async () => {
    stub(npmRoute("none"));
    const { result } = await run("npm", [tool("greptile")]);
    expect(result).toMatchObject({ status: "ok", counts: { not_found: 1, failed: 0 } });
  });

  it("an unpublished package (no versions, time.unpublished) is a real not_found", async () => {
    stub(npmRoute("none", { doc: () => json({ name: "greptile", time: { unpublished: { name: "x" } } }) }));
    const { result } = await run("npm", [tool("greptile")]);
    expect(result.counts).toMatchObject({ not_found: 1, failed: 0 });
  });

  // #610: guessed names and search hits are gone; only the approved package is recorded.
  it("a guessed name or a search hit is never recorded for a tool without an approved package", async () => {
    const urls = stub((url) =>
      isSearch(url) ? json({ objects: [{ package: { name: "proto-ai" } }] }) : url.includes("(") ? json({}, 405) : npmRoute("proto-ai")(url)
    );
    const { result, store } = await run("npm", [tool("mcp-x", "Proto (MCP)")]);
    expect(result).toMatchObject({ status: "ok", counts: { recorded: 0, not_found: 1, failed: 0 } });
    expect(urls).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it("one failed tool leaves the other tools of the shard recorded: partial, not failed", async () => {
    stub((url) => (url.includes("broken") ? json({}, 503) : npmRoute("greptile")(url)));
    const { result, store } = await run("npm", [tool("broken"), tool("greptile")], {}, npmAllowList(["broken", "greptile"]));
    expect(result).toMatchObject({ status: "partial", counts: { attempted: 2, recorded: 1, failed: 1 } });
    expect(store.rows.map((r) => r.toolSlug)).toEqual(["greptile"]);
  });
});

describe("#95 npm: bounded retry inside the shard deadline", () => {
  it("a 429 then 200 is recorded, shard ok; Retry-After is waited out", async () => {
    const at: number[] = [];
    stub((url, _init, seen) => {
      if (isMonth(url)) {
        at.push(Date.now());
        return seen === 0 ? json({}, 429, { "retry-after": "3" }) : downloads(400);
      }
      return npmRoute("greptile")(url);
    });
    const { result, store } = await run("npm", [tool("greptile")]);
    expect(npmLeaves(store)["downloads_last_month"]?.value).toBe(400);
    expect(result.status).toBe("ok");
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(3_000);
  });

  it("asks for downloads only for the package it returns, and reads the registry document once", async () => {
    // #610: a tool with no approved package asks for nothing, downloads included.
    const urls = stub((url) => (url.endsWith("/zq") && !isMonth(url) && !isWeek(url) ? npmDoc("zq", "a fish") : npmRoute("none")(url)));
    await run("npm", [tool("zq", "Zq")]);
    expect(urls.filter((u) => isMonth(u) || isWeek(u))).toHaveLength(0);
    const matched = stub(npmRoute("greptile"));
    await run("npm", [tool("greptile")]);
    expect(matched).toHaveLength(3);
  });

  // The load of npm shard 0: 40 of 56 tools have a package (159 recorded over 4 shards). 589 ms a
  // request is the latency at which the collector before retries takes that shard's 216 s.
  // The 429s are spread evenly, so a retry usually succeeds; a longer outage can still skip tools.
  it("56 tools with 27% of downloads calls 429 and Retry-After 5: no tool is skipped", async () => {
    let calls = 0;
    let limited = 0;
    stub(async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 589));
      if (isMonth(url) || isWeek(url)) {
        const refuse = (calls++ * 27) % 100 < 27;
        if (refuse) limited++;
        return refuse ? json({}, 429, { "retry-after": "5" }) : downloads(400);
      }
      if (isSearch(url)) return json({ objects: [] });
      const name = url.split("/").pop()!;
      return name.startsWith("agent-") ? npmDoc(name) : json({}, 404);
    });
    const tools = Array.from({ length: 56 }, (_, i) => tool(i < 40 ? `agent-${i}` : `none-${i}`));
    // #610: each tool's approved package is its slug; the 16 `none-` packages do not exist.
    const { result, store } = await run("npm", tools, {}, npmAllowList(tools.map((t) => t.slug)));
    expect(result.counts.skipped_timeout).toBe(0);
    expect(limited / calls).toBeCloseTo(0.27, 1);
    expect(result.counts).toMatchObject({ attempted: 56, recorded: 40, not_found: 16, failed: 0 });
    const weeks = store.rows.map((r) => r.metrics["npm"]!["downloads_last_week"]?.value);
    expect(weeks).toContain(undefined);
    expect(weeks).not.toContain(0);
  });

  it("56 tools with every downloads call 429 and Retry-After 60 still end at the 270 s deadline, with no 0 stored", async () => {
    stub((url) => (isMonth(url) || isWeek(url) ? json({}, 429, { "retry-after": "60" }) : npmDoc(url.split("/").pop()!)));
    const slugs = Array.from({ length: 56 }, (_, i) => `agent-${i}`);
    const { result, store } = await run("npm", slugs.map((slug) => tool(slug)), {}, npmAllowList(slugs));
    expect(result.finishedAt.getTime() - result.startedAt.getTime()).toBeLessThanOrEqual(271_000);
    expect(result.status).toBe("partial");
    expect(result.counts.skipped_timeout).toBeGreaterThan(0);
    expect(store.rows.every((r) => !("downloads_last_month" in r.metrics["npm"]!))).toBe(true);
  });
});

describe("#95 vscode: a failed query is never not_found or 0 installs", () => {
  const ext = (statistics: unknown = [{ statisticName: "install", value: 5000 }]) => ({
    publisher: { publisherName: "saoudrizwan" },
    extensionName: "claude-dev",
    displayName: "Cline",
    shortDescription: "AI agent",
    statistics,
    versions: [{ version: "1", lastUpdated: "2026-12-01" }],
  });
  const gallery = (...extensions: unknown[]) => json({ results: [{ extensions }] });

  it.each(FAILURES)("lookup by id %s: the tool is failed", async (_name, reply) => {
    stub(() => reply());
    const { result, store } = await run("vscode", [tool("cline", "Cline")]);
    expect(result).toMatchObject({ status: "partial", counts: { recorded: 0, not_found: 0, failed: 1 } });
    expect(store.rows).toHaveLength(0);
  });

  // #610: the search no longer picks an extension; a tool without an approved one sends no request.
  it.each(FAILURES)("search %s is never reached: an unlisted tool is not_found with no request", async (_name, reply) => {
    const urls = stub(() => reply());
    const { result, store } = await run("vscode", [tool("unmapped")]);
    expect(result.counts).toMatchObject({ recorded: 0, not_found: 1, failed: 0 });
    expect(urls).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it("a 503 then 200 is recorded, with the query body sent again", async () => {
    const bodies: unknown[] = [];
    stub((_url, init, seen) => {
      bodies.push(init?.body);
      return seen === 0 ? json({}, 503) : gallery(ext());
    });
    const { result, store } = await run("vscode", [tool("cline", "Cline")]);
    expect(result.status).toBe("ok");
    expect(store.rows[0]?.metrics["vscode"]?.["installs"]?.value).toBe(5000);
    expect(bodies[1]).toBe(bodies[0]);
  });

  it("an extension without an install statistic is an incomplete body, not 0 installs", async () => {
    stub(() => gallery(ext([])));
    const { result } = await run("vscode", [tool("cline", "Cline")]);
    expect(result.counts).toMatchObject({ recorded: 0, failed: 1 });
  });

  it("a real 0 installs and an absent rating stay 0; an empty result is a real not_found", async () => {
    stub(() => gallery(ext([{ statisticName: "install", value: 0 }])));
    const { store } = await run("vscode", [tool("cline", "Cline")]);
    expect(store.rows[0]?.metrics["vscode"]).toMatchObject({ installs: { value: 0 }, rating: { value: 0 } });
    stub(() => gallery());
    const { result } = await run("vscode", [tool("unmapped")]);
    expect(result).toMatchObject({ status: "ok", counts: { not_found: 1, failed: 0 } });
  });
});

describe("#95 pypi and github: an incomplete body is a failure, never 0 or not_found", () => {
  const PACKAGE = { info: { name: "aider-chat", version: "1.0.0", summary: "AI pair programming" } };

  it.each([
    ["pypistats body with no last_month", (url: string) => (url.includes("pypistats") ? json({ data: {} }) : json(PACKAGE))],
    ["PyPI body with no info", () => json({})],
  ])("%s: the tool is failed", async (_name, route) => {
    stub(route);
    const { result, store } = await run("pypi", [tool("aider", "Aider")]);
    expect(result).toMatchObject({ status: "partial", counts: { recorded: 0, not_found: 0, failed: 1 } });
    expect(store.rows).toHaveLength(0);
  });

  const REPO = { stargazers_count: 7, forks_count: 2, watchers_count: 7, open_issues_count: 0, subscribers_count: 1 };
  const alpha = tool("alpha", "alpha", { github_url: "https://github.com/org/alpha" });
  const rate = () => json({ resources: { core: { remaining: 5000, reset: 1_900_000_000, limit: 5000 } } });
  const github = (repo: Reply, commits: Reply = () => json([{}]), limit: Reply = rate) => (url: string) =>
    url.endsWith("/rate_limit") ? limit() : url.includes("/commits") ? commits() : url.includes("/contributors") ? json([{}]) : repo();

  it.each([
    ["a repo body with no star count", github(() => json({ full_name: "org/alpha" }))],
    ["a commits body that is not a list", github(() => json(REPO), () => json({ message: "x" }))],
  ])("github: %s fails the tool", async (_name, route) => {
    stub(route);
    const { result, store } = await run("github", [alpha], { METRICS_GITHUB_TOKEN: "t" });
    expect(result).toMatchObject({ status: "partial", counts: { recorded: 0, failed: 1 } });
    expect(store.rows).toHaveLength(0);
  });

  it("github: one 502 on the token check and one on the repo call are retried; a real 0 stays 0", async () => {
    stub((url, _init, seen) => (seen === 0 && !url.includes("?") ? json({}, 502) : github(() => json(REPO))(url)));
    const { result, store } = await run("github", [alpha], { METRICS_GITHUB_TOKEN: "t" });
    expect(result.status).toBe("ok");
    expect(store.rows[0]?.metrics["github"]).toMatchObject({ stars: { value: 7 }, open_issues: { value: 0 } });
  });
});

describe("#95 the publish scores a failed npm figure from the older good value", () => {
  const PERIOD = "2027-01";
  const leaf = (value: unknown) => ({ value, source: "npm-registry", as_of: "2026-12-06T04:20:00Z" });
  // #610: rows carry the slug and the approved package name, as the collector writes them.
  const OLDER: MetricsHistoryRow = {
    toolId: "id-greptile",
    toolSlug: "greptile",
    collectedDate: "2026-12-06",
    metrics: { npm: { package_name: leaf("greptile"), downloads_last_month: leaf(9_000_000), downloads_last_week: leaf(7) } },
  };

  async function score(rows: MetricsHistoryRow[], liveNpm?: number): Promise<RankingEntry> {
    const source: RankingSourceTool = {
      id: "id-greptile",
      name: "Greptile",
      slug: "greptile",
      category: "code-review",
      status: "active",
      data: { metrics: liveNpm === undefined ? {} : { npm: { package_name: "greptile", downloads_last_month: liveNpm } } },
    };
    let saved: RankingEntry[] = [];
    await regenerateRankings({
      now: () => new Date("2027-01-01T09:00:00Z"),
      period: PERIOD,
      usePointInTimeMetrics: true,
      persistence: {
        loadActiveTools: async () => [source],
        loadCurrentRankings: async () => null,
        saveSnapshot: async ({ data }) => {
          saved = data;
        },
        loadMetricsHistoryForPeriod: async () => foldHistoryRows(rows),
        loadLatestMetricsCollectedDate: async () => "2027-01-01",
        loadCollectionLedger: async () => healthyLedger(),
      },
    });
    return saved[0]!;
  }

  it("collect with a failed month figure, fold, publish: scored as 9M downloads, not 0", async () => {
    stub(npmRoute("greptile", { month: () => json({}, 429) }));
    const { store } = await run("npm", [tool("greptile")]);
    const row = store.rows[0]!;
    const newest: MetricsHistoryRow = { toolId: row.toolId, toolSlug: row.toolSlug, collectedDate: row.collectedDate, metrics: row.metrics };

    const folded = foldHistoryRows([OLDER, newest]).get("id-greptile")!;
    expect(folded.metrics["npm"]).toMatchObject({
      downloads_last_month: { value: 9_000_000 },
      downloads_last_week: { value: 100 },
      current_version: { value: "1.0.0" },
    });
    // The input rows are not changed by the fold.
    expect(newest.metrics["npm"]).not.toHaveProperty("downloads_last_month");

    const failed = await score([OLDER, newest]);
    const good = await score([OLDER]);
    const zero = await score([{ ...OLDER, metrics: { npm: { package_name: leaf("greptile"), downloads_last_month: leaf(0) } } }]);
    expect(failed.factor_scores["developerAdoption"]).toBe(good.factor_scores["developerAdoption"]);
    expect(failed.factor_scores["developerAdoption"]).toBeGreaterThan(zero.factor_scores["developerAdoption"]!);
  });

  it("a real 0 in the newest row is kept: the older value does not replace it", () => {
    const newest = { ...OLDER, collectedDate: "2027-01-01", metrics: { npm: { package_name: leaf("greptile"), downloads_last_month: leaf(0) } } };
    expect(foldHistoryRows([OLDER, newest]).get("id-greptile")!.metrics["npm"]!["downloads_last_month"]).toEqual(leaf(0));
  });

  it("the nearest older usable value is taken; a flagged one is passed over", () => {
    const flagged = {
      ...OLDER,
      collectedDate: "2026-12-30",
      metrics: { npm: { package_name: leaf("greptile"), downloads_last_month: { ...leaf("n/a"), flags: ["non_numeric"] } } },
    };
    const newest = { ...OLDER, collectedDate: "2027-01-01", metrics: { npm: { package_name: leaf("greptile") } } };
    expect(foldHistoryRows([flagged, newest, OLDER]).get("id-greptile")!.metrics["npm"]!["downloads_last_month"]).toEqual(leaf(9_000_000));
  });

  describe("npm zeros stored before 2027-01-01 (a failed request was stored as 0 then)", () => {
    const zeroRow = (collectedDate: string): MetricsHistoryRow => ({
      ...OLDER,
      collectedDate,
      metrics: { npm: { package_name: leaf("greptile"), downloads_last_month: leaf(0) } },
    });
    const monthOf = (...rows: MetricsHistoryRow[]) => foldHistoryRows(rows).get("id-greptile")!.metrics["npm"]!["downloads_last_month"];

    it("a figure that failed on 01-01 passes over the 12-30 zero to the 12-06 value, and scores from it", async () => {
      const newest = { ...OLDER, collectedDate: "2027-01-01", metrics: { npm: { package_name: leaf("greptile"), current_version: leaf("1.0.0") } } };
      const rows = [OLDER, zeroRow("2026-12-30"), newest];
      expect(monthOf(...rows)).toEqual(leaf(9_000_000));
      expect((await score(rows)).factor_scores["developerAdoption"]).toBe((await score([OLDER])).factor_scores["developerAdoption"]);
    });

    it("a tool with no 01-01 row at all passes over the 12-30 zero too", () => {
      expect(monthOf(OLDER, zeroRow("2026-12-30"))).toEqual(leaf(9_000_000));
    });

    it("with only old zeros the figure is absent, so the live value stays", async () => {
      expect(monthOf(zeroRow("2026-12-06"), zeroRow("2026-12-30"))).toBeUndefined();
      expect((await score([zeroRow("2026-12-30")], 9_000_000)).factor_scores["developerAdoption"]).toBe(
        (await score([OLDER])).factor_scores["developerAdoption"]
      );
    });

    it("a 0 collected from 2027-01-01 on is a real answer and is kept; the stored rows are not changed", () => {
      const old = zeroRow("2026-12-30");
      expect(monthOf(OLDER, old, zeroRow("2027-01-01"))).toEqual(leaf(0));
      expect(old.metrics).toEqual({ npm: { package_name: leaf("greptile"), downloads_last_month: leaf(0) } });
    });

    it("an old 0 of another collector is kept: pypi already failed the tool on a failed request", () => {
      const pypi = { ...OLDER, collectedDate: "2026-12-30", metrics: { pypi: { downloads_last_month: leaf(0) } } };
      expect(foldHistoryRows([pypi]).get("id-greptile")!.metrics["pypi"]).toEqual({ downloads_last_month: leaf(0) });
    });
  });

  it("the partial shard makes the freshness check stale and names the shard", async () => {
    stub(npmRoute("greptile", { month: () => json({}, 429) }));
    const { result } = await run("npm", [tool("greptile")]);
    const ledger = healthyLedger().map((r) => (r.collector === "npm" && r.shard === 0 ? { ...r, status: result.status } : r));
    const freshness = assessMetricsFreshness(PERIOD, "2027-01-01", { npm: "2027-01-01" }, assessLedgerShards(ledger));
    expect(freshness.status).toBe("stale");
    expect(freshness.reason).toContain("npm shard 0/4 (partial)");
  });
});
