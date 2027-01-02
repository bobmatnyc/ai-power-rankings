/**
 * #610: only the approved npm package and VS Code extension feed a score.
 *
 * Why: the collectors picked packages by a known-id map, data fields, guessed names and a
 *   search, so a tool could be credited with another vendor's package; the fold kept a wrong
 *   match as the newest row and filled a failed figure from any older row; the scoring read
 *   any npm or VS Code block in tools.data.
 * What: each case drives code that exists before #610 (the real adapters through
 *   `runMetricsShard()` with `fetch` stubbed, `foldHistoryRows`, `applyMetricsHistorySnapshot`,
 *   `regenerateRankings()` over an in-memory port) with the checked-in allow-list's real slugs,
 *   so the file runs against the pre-fix code and fails per case there.
 * Test: `npx vitest run tests/unit/package-allowlist-regression-610.test.ts`. No network, no database.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CollectorPart, type CollectorTool, createCollectorAdapter } from "../../lib/metrics-collectors/registry";
import { type HistoryRow, type MetricsHistoryStore, runMetricsShard, type ShardResult } from "../../lib/metrics-history/collect-shard";
import { applyMetricsHistorySnapshot, foldHistoryRows, type MetricsHistoryRow } from "../../lib/metrics-history/point-in-time";
import { type RankingSourceTool, regenerateRankings } from "../../lib/services/ranking-generation.service";
import { healthyLedger } from "./helpers/collection-ledger";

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

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const tool = (slug: string, data: unknown = {}): CollectorTool => ({ id: `id-${slug}`, slug, name: slug, data });

/** Stubs fetch with `route`; returns the URL log. */
function stub(route: (url: string, body: string) => Response): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(String(url));
      return route(String(url), String(init?.body ?? ""));
    })
  );
  return urls;
}

async function run(part: CollectorPart, tools: CollectorTool[]) {
  const store = new MemoryStore(tools);
  const { result } = await runMetricsShard(
    { part, shard: 0, of: 1 },
    { store, createAdapter: (signal) => createCollectorAdapter(part, { signal, env: {} }) }
  );
  return { result, store };
}

const npmDoc = (name: string) =>
  json({ name, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { description: "AI coding agent CLI" } }, time: { "1.0.0": "2026-12-01" } });

/** npm answers: a registry document for every name in `docs` (by name), downloads 400 for any. */
const npmRoute = (docs: Record<string, string>) => (url: string) => {
  if (url.includes("/downloads/point/")) return json({ downloads: 400 });
  if (url.includes("/-/v1/search")) return json({ objects: [{ package: { name: "agent-cli-ai" } }] });
  const name = decodeURIComponent(url.split("/").pop()!);
  return docs[name] ? npmDoc(docs[name]!) : json({}, 404);
};

const gallery = (publisher: string, extensionName: string) =>
  json({
    results: [
      {
        extensions: [
          {
            publisher: { publisherName: publisher },
            extensionName,
            displayName: extensionName,
            shortDescription: "AI coding assistant",
            statistics: [{ statisticName: "install", value: 5_000_000 }],
            versions: [{ version: "1", lastUpdated: "2026-12-01" }],
          },
        ],
      },
    ],
  });

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#610 collectors use only the approved package", () => {
  it("npm: a tool the allow-list gives none (aider) sends no request, not the hard-coded aider-chat", async () => {
    const urls = stub(npmRoute({ "aider-chat": "aider-chat", aider: "aider" }));
    const { result, store } = await run("npm", [tool("aider")]);
    expect(urls).toEqual([]);
    expect(store.rows).toHaveLength(0);
    expect(result.counts).toMatchObject({ not_found: 1, recorded: 0, failed: 0 });
  });

  it("npm: a package named in tools.data or found by search is not collected for an unlisted tool", async () => {
    const urls = stub(npmRoute({ "selah-cli": "selah-cli", "agent-cli-ai": "agent-cli-ai", "bolt-new": "bolt-new" }));
    const { store } = await run("npm", [tool("bolt-new", { npm_package: "selah-cli" })]);
    expect(urls).toEqual([]);
    expect(store.rows).toHaveLength(0);
  });

  it("npm: a listed tool asks for its approved package only and stores it", async () => {
    const urls = stub(npmRoute({ cline: "cline" }));
    const { store } = await run("npm", [tool("cline", { npm_package: "cline-fork" })]);
    expect(urls.every((u) => u.endsWith("/cline"))).toBe(true);
    expect(store.rows[0]?.metrics["npm"]?.["package_name"]?.value).toBe("cline");
  });

  it("npm: a registry document for another name is a failure, never stored as the approved package", async () => {
    stub(npmRoute({ cline: "cline-renamed" }));
    const { result, store } = await run("npm", [tool("cline")]);
    expect(store.rows).toHaveLength(0);
    expect(result.counts).toMatchObject({ recorded: 0, failed: 1 });
  });

  it("vscode: aider sends no request, not the rejected MattFlower.aider", async () => {
    const urls = stub(() => gallery("MattFlower", "aider"));
    const { result, store } = await run("vscode", [tool("aider")]);
    expect(urls).toEqual([]);
    expect(store.rows).toHaveLength(0);
    expect(result.counts).toMatchObject({ not_found: 1, failed: 0 });
  });

  it("vscode: an unlisted tool gets nothing from a search hit", async () => {
    const urls = stub(() => gallery("Sixth", "glyde"));
    const { store } = await run("vscode", [tool("bolt-new")]);
    expect(urls).toEqual([]);
    expect(store.rows).toHaveLength(0);
  });
});

const leaf = (value: unknown) => ({ value, source: "npm-registry", as_of: "2026-12-01T00:00:00Z" });
const vleaf = (value: unknown) => ({ value, source: "vscode-marketplace", as_of: "2026-12-01T00:00:00Z" });
/** History row for cline (approved npm `cline`) carrying npm leaves; `toolSlug` as the store writes it. */
const clineRow = (collectedDate: string, npm: Record<string, unknown>): MetricsHistoryRow =>
  ({ toolId: "id-cline", toolSlug: "cline", collectedDate, metrics: { npm } }) as MetricsHistoryRow;

describe("#610 the fold reads only approved packages", () => {
  it("a newer block of another package does not hide the older approved one", () => {
    const folded = foldHistoryRows([
      clineRow("2026-12-01", { package_name: leaf("cline"), downloads_last_month: leaf(100) }),
      clineRow("2027-01-01", { package_name: leaf("cline-impostor"), downloads_last_month: leaf(9_000_000) }),
    ]).get("id-cline");
    expect(folded?.metrics["npm"]?.["downloads_last_month"]).toEqual(leaf(100));
    expect(folded?.parts["npm"]).toBe("2026-12-01");
  });

  it("fail-open arm: the approved package's failed month figure is not filled from an older row of another package", () => {
    const folded = foldHistoryRows([
      clineRow("2026-12-01", { package_name: leaf("cline-impostor"), downloads_last_month: leaf(9_000_000) }),
      clineRow("2027-01-01", { package_name: leaf("cline"), current_version: leaf("1.0.0") }),
    ]).get("id-cline");
    expect(folded?.metrics["npm"]).not.toHaveProperty("downloads_last_month");
    expect(folded?.metrics["npm"]?.["package_name"]).toEqual(leaf("cline"));
  });

  it("fail-open arm: when the approved package's fetch failed (no new row), an older row of another package is not the newest", () => {
    const folded = foldHistoryRows([clineRow("2026-12-01", { package_name: leaf("cline-impostor"), downloads_last_month: leaf(9_000_000) })]);
    expect(folded.get("id-cline")?.metrics["npm"]).toBeUndefined();
  });

  it("a block for a tool the allow-list gives none is dropped, whatever its date", () => {
    const folded = foldHistoryRows([
      { toolId: "id-aider", toolSlug: "aider", collectedDate: "2027-01-01", metrics: { vscode: { extension_id: vleaf("MattFlower.aider"), installs: vleaf(900) } } },
    ] as MetricsHistoryRow[]);
    expect(folded.get("id-aider")?.metrics["vscode"]).toBeUndefined();
  });

  it("VS Code ids compare case-insensitively: the approved AmazonWebServices id matches a lowercase row", () => {
    const folded = foldHistoryRows([
      {
        toolId: "id-q",
        toolSlug: "amazon-q-developer",
        collectedDate: "2027-01-01",
        metrics: { vscode: { extension_id: vleaf("amazonwebservices.amazon-q-vscode"), installs: vleaf(1_000) } },
      },
    ] as MetricsHistoryRow[]);
    expect(folded.get("id-q")?.metrics["vscode"]?.["installs"]).toEqual(vleaf(1_000));
  });
});

describe("#610 stored tool data counts only for the approved package", () => {
  const merge = (target: Record<string, unknown>, override: Record<string, unknown>) => {
    for (const [part, leaves] of Object.entries(override)) {
      const block = (target[part] ?? {}) as Record<string, unknown>;
      for (const [key, node] of Object.entries(leaves as Record<string, { value: unknown }>)) block[key] = node.value;
      target[part] = block;
    }
  };

  it("fail-open arm: a stored block of another package is replaced whole, so none of its figures survive the merge", () => {
    const stored = { id: "id-cline", slug: "cline", data: { metrics: { npm: { package_name: "cline-impostor", downloads_last_month: 9_000_000 } } } };
    const history = foldHistoryRows([clineRow("2027-01-01", { package_name: leaf("cline"), current_version: leaf("1.0.0") })]);
    const { tools } = applyMetricsHistorySnapshot([stored], history, "2027-02", merge);
    expect(tools[0]!.data!["metrics"]).toEqual({ npm: { package_name: "cline", current_version: "1.0.0" } });
  });

  async function adoption(npm: Record<string, unknown> | undefined, pointInTime = false): Promise<number> {
    const source: RankingSourceTool = {
      id: "id-aider",
      name: "Aider",
      slug: "aider",
      category: "code-editor",
      status: "active",
      data: { metrics: npm ? { npm } : {} },
    };
    let score = Number.NaN;
    await regenerateRankings({
      now: () => new Date("2027-02-01T09:00:00Z"),
      period: "2027-02",
      usePointInTimeMetrics: pointInTime,
      metricsFreshness: "off",
      persistence: {
        loadActiveTools: async () => [source],
        loadCurrentRankings: async () => null,
        saveSnapshot: async ({ data }) => {
          score = data[0]!.factor_scores["developerAdoption"]!;
        },
        loadMetricsHistoryForPeriod: async () => new Map(),
        loadLatestMetricsCollectedDate: async () => "2027-02-01",
        loadCollectionLedger: async () => healthyLedger(),
      },
    });
    return score;
  }

  it.each([
    ["live scoring", false],
    ["point-in-time scoring, tool without history", true],
  ])("%s: aider's stored npm block for aider-chat scores as no npm figure", async (_name, pit) => {
    const wrong = await adoption({ package_name: "aider-chat", downloads_last_month: 2_000_000 }, pit);
    expect(wrong).toBe(await adoption(undefined, pit));
  });
});
