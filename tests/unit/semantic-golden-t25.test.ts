import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * ai-T25 goldens: the conventional API baseline the semantic API must leave unchanged.
 *
 * Why: the semantic API (`/api/semantic/**`) runs beside the conventional routes and may
 *   share domain code with them. Every conventional response (status, headers including
 *   CORS and Cache-Control, body) and its route-access class must stay byte-for-byte the
 *   same. These snapshots were recorded at main 4b91c0c8, before any shared-code change,
 *   so a later refactor that changes a byte fails here.
 * What: one synthetic data set (harness, model and productivity boards with a tie, a
 *   noindex tool, an unmeasured model, a tool of another kind, a legacy combined row) in
 *   the in-memory store, then each conventional handler is called directly. Volatile
 *   values (the current time, processing time) are normalised; everything else is kept.
 * Test: `npx vitest run tests/unit/semantic-golden-t25.test.ts`. No database, no network.
 */

vi.mock("server-only", () => ({}));
vi.mock("../../lib/db/connection", () => {
  // Every raw query chain resolves to no rows (ranking_versions, articles, tool links).
  const chain: unknown = new Proxy(() => chain, {
    get: (_target, key) => (key === "then" ? (resolve: (v: unknown[]) => void) => resolve([]) : chain),
    apply: () => chain,
  });
  return { getDb: () => chain };
});
vi.mock("../../lib/db/repositories/rankings.repository", async () => (await import("./fixtures/semantic-store-t25")).rankingsModule());
vi.mock("../../lib/db/repositories/tools.repository", async () => (await import("./fixtures/semantic-store-t25")).toolsModule());
vi.mock("../../lib/db/repositories/companies.repository", () => ({ companiesRepository: { findByIds: async () => [] } }));
vi.mock("../../lib/services/tool-scoring.service", () => ({
  toolScoringService: { getToolScoring: async () => null, calculateCurrentScore: () => ({}) },
}));
vi.mock("../../lib/db/repositories/news", () => ({ NewsRepository: class { async searchByToolName() { return []; } } }));

import * as rankingsRoute from "../../app/api/rankings/route";
import * as currentRoute from "../../app/api/rankings/current/route";
import * as trendingRoute from "../../app/api/rankings/trending/route";
import * as toolsRoute from "../../app/api/tools/route";
import * as toolJsonRoute from "../../app/api/tools/[slug]/json/route";
import { loadCurrentRankings } from "../../lib/rankings/current-rankings";
import { clearCache } from "../../lib/memory-cache";
import { routeAccess } from "../../lib/route-access";
import { addSnapshot, addTool, CODING_METRIC, resetStore, store, uuid } from "./fixtures/semantic-store-t25";

const NOW_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Replace ISO strings within a day of now with "<now>", so only the clock is normalised. */
function normalise(value: unknown): unknown {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) {
    return Math.abs(Date.parse(value) - Date.now()) < NOW_WINDOW_MS ? "<now>" : value;
  }
  if (Array.isArray(value)) return value.map(normalise);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v)]));
  }
  return value;
}

async function capture(response: Response) {
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    // The clock-valued headers are normalised; every other header is kept as sent.
    headers[k] = k === "x-processing-time" ? "<ms>" : k === "x-last-modified" || k === "x-response-time" ? "<now>" : v;
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? normalise(JSON.parse(text)) : text;
  } catch {
    body = text;
  }
  return { status: response.status, headers: Object.fromEntries(Object.entries(headers).sort()), body };
}

/** The shared synthetic data set (also documented in the file header). */
function seedGoldenData() {
  resetStore();
  const h = [1, 2, 3, 4].map((n) => addTool({ id: uuid(n), slug: `h${n}-slug`, name: `Harness ${n}`, kind: "harness" }));
  const noindex = addTool({ id: uuid(5), slug: "anthropic", name: "Anthropic", kind: "harness" });
  const other = addTool({ id: uuid(31), slug: "o1-slug", name: "Other 1", kind: "other" });
  const m1 = addTool({ id: uuid(11), slug: "m1-slug", name: "Model 1", kind: "model", data: { ...CODING_METRIC } });
  const m2 = addTool({ id: uuid(12), slug: "m2-slug", name: "Model 2", kind: "model", data: { ...CODING_METRIC } });
  const m3 = addTool({ id: uuid(13), slug: "m3-slug", name: "Model 3 (unmeasured)", kind: "model" });
  const p = [1, 2].map((n) => addTool({ id: uuid(20 + n), slug: `p${n}-slug`, name: `Productivity ${n}`, kind: "productivity" }));
  addSnapshot({
    id: uuid(101), list: "harness", period: "2026-11", version: "8.0",
    entries: [{ tool: h[0]!, rank: 1, score: 88, factors: { innovation: 70 } }, { tool: h[1]!, rank: 2, score: 84 }, { tool: h[2]!, rank: 3, score: 80 }],
  });
  addSnapshot({
    id: uuid(102), list: "harness", period: "2026-12", version: "8.1", current: true,
    entries: [
      { tool: h[1]!, rank: 1, score: 90, previous: 2, factors: { agenticCapability: 0, innovation: 60 } },
      { tool: h[0]!, rank: 2, score: 85, previous: 1 },
      { tool: h[2]!, rank: 3, score: 85, previous: 3 },
      { tool: noindex, rank: 4, score: 80 },
      { tool: h[3]!, rank: 5, score: 70 },
      { tool: other, rank: 6, score: 60 },
    ],
  });
  addSnapshot({
    id: uuid(201), list: "model", period: "2026-12", version: "8.1", current: true,
    entries: [{ tool: m3, rank: 1, score: 95 }, { tool: m1, rank: 2, score: 90, previous: 1 }, { tool: m2, rank: 3, score: 88, previous: 2 }],
  });
  addSnapshot({
    id: uuid(301), list: "productivity", period: "2026-12", version: "8.1", current: true,
    entries: [{ tool: p[0]!, rank: 1, score: 75 }, { tool: p[1]!, rank: 2, score: 74 }],
  });
  addSnapshot({
    id: uuid(901), list: "combined", period: "2026-10", version: "7.10", current: true,
    entries: [{ tool: h[0]!, rank: 1, score: 91 }, { tool: m1, rank: 2, score: 89 }, { tool: h[1]!, rank: 3, score: 87 }],
  });
}

beforeEach(() => {
  seedGoldenData();
  clearCache();
  vi.stubEnv("NODE_ENV", "production");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const req = (path: string) => new Request(`https://example.test${path}`);

describe("ai-T25 golden: conventional ranking routes", () => {
  it.each(["", "?list=model", "?list=models", "?list=productivity", "?list=bogus", "?list=model&kind=harness"])(
    "GET /api/rankings%s",
    async (query) => {
      expect(await capture(await rankingsRoute.GET(req(`/api/rankings${query}`)))).toMatchSnapshot();
    }
  );

  it.each(["", "?list=model", "?kind=productivity", "?list=bogus"])("GET /api/rankings/current%s", async (query) => {
    expect(await capture(await currentRoute.GET(req(`/api/rankings/current${query}`)))).toMatchSnapshot();
  });

  it("GET /api/rankings/current for a list with no current row is the 404 body", async () => {
    store.snapshots = store.snapshots.filter((s) => s.list !== "productivity");
    expect(await capture(await currentRoute.GET(req("/api/rankings/current?list=productivity")))).toMatchSnapshot();
  });

  it("GET /api/rankings/current: a failed read is the 500 body", async () => {
    store.failing = true;
    expect(await capture(await currentRoute.GET(req("/api/rankings/current")))).toMatchSnapshot();
  });

  it("OPTIONS /api/rankings/current", async () => {
    expect(await capture(await currentRoute.OPTIONS())).toMatchSnapshot();
  });

  it.each(["", "?list=model&months=all", "?list=bogus"])("GET /api/rankings/trending%s", async (query) => {
    expect(await capture(await trendingRoute.GET(req(`/api/rankings/trending${query}`) as never))).toMatchSnapshot();
  });

  it("OPTIONS /api/rankings/trending", async () => {
    expect(await capture(await trendingRoute.OPTIONS())).toMatchSnapshot();
  });
});

describe("ai-T25 golden: conventional tool routes", () => {
  it("GET /api/tools", async () => {
    expect(await capture(await toolsRoute.GET())).toMatchSnapshot();
  });

  it.each(["h2-slug", "m3-slug", "m1-slug", "no-such-tool"])("GET /api/tools/%s/json", async (slug) => {
    const response = await toolJsonRoute.GET(req(`/api/tools/${slug}/json`) as never, { params: Promise.resolve({ slug }) });
    expect(await capture(response)).toMatchSnapshot();
  });

  it("OPTIONS /api/tools/[slug]/json", async () => {
    expect(await capture(await toolJsonRoute.OPTIONS())).toMatchSnapshot();
  });
});

describe("ai-T25 golden: site board reads and permissions", () => {
  it.each(["harness", "model", "productivity"] as const)("loadCurrentRankings(%s) board rows", async (list) => {
    // Keep the original display contract frozen. The semantic entries are checked separately.
    const { entries, ...board } = (await loadCurrentRankings(list))!;
    expect(entries).toHaveLength(board.rankings.length);
    expect(normalise(JSON.parse(JSON.stringify(board)))).toMatchSnapshot();
  });

  it("route-access classes of the conventional and protected API paths", () => {
    const paths = [
      "/api/rankings", "/api/rankings/current", "/api/rankings/trending", "/api/tools", "/api/tools/x/json",
      "/api/news", "/api/data/db-status", "/api/ai/analyze", "/api/airank", "/api/user/preferences", "/api/revalidate",
    ];
    expect(Object.fromEntries(paths.map((p) => [p, routeAccess(new NextRequest(`http://localhost${p}`))]))).toMatchSnapshot();
  });
});
