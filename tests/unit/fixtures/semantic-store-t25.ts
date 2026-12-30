/**
 * An in-memory rankings + tools store for the ai-T25 semantic API and golden tests.
 *
 * Why: there is no local database, and the conventional routes and the semantic routes
 *   must be shown to read the same stored rows. One store backs both repositories, so a
 *   test builds the data once and calls either interface's handler on it.
 * What: `store` holds `tools` rows (column fields plus the JSONB `data`) and `rankings`
 *   rows. `RankingsRepositoryMock` and `ToolsRepositoryMock` answer the read methods the
 *   routes call with the semantics of `lib/db/repositories/*` (UUID-or-data-id lookups,
 *   the `mapDbToolToData` spread, list filters, period-desc order). Tests wire them with
 *   `vi.mock(<repo path>, async () => (await import("./fixtures/semantic-store-t25")).rankingsModule())`.
 *   `failing` makes every read throw. All data here is synthetic.
 * Test: used by `tests/unit/semantic-*-t25.test.ts`.
 */

export interface StoredTool {
  id: string; // tools.id UUID
  slug: string;
  name: string;
  kind: string;
  status: string;
  category: string;
  subcategory: string | null;
  openWeight: boolean;
  data: Record<string, unknown>;
}

export interface StoredSnapshot {
  id: string;
  period: string;
  list: string;
  algorithm_version: string;
  is_current: boolean;
  published_at: Date | null;
  data: unknown;
  created_at: Date;
  updated_at: Date;
}

export const store = {
  tools: [] as StoredTool[],
  snapshots: [] as StoredSnapshot[],
  failing: false,
};

export function resetStore(): void {
  store.tools = [];
  store.snapshots = [];
  store.failing = false;
}

/** A synthetic UUID: `uuid(7)` is `00000000-0000-4000-8000-000000000007`. */
export function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/** #329: a Vals TB 4.0 figure with provenance, so a model stays on the metric-gated board. */
export const CODING_METRIC = {
  metrics: { terminal_bench: 50 },
  metrics_provenance: { terminal_bench: { source: "https://www.vals.ai/benchmarks/terminal-bench-4" } },
};

export function addTool(t: Partial<StoredTool> & { id: string; slug: string; name?: string; kind?: string }): StoredTool {
  const row: StoredTool = {
    name: t.name ?? `Tool ${t.slug}`,
    kind: t.kind ?? "harness",
    status: "active",
    category: "code-editor",
    subcategory: null,
    openWeight: false,
    data: {},
    ...t,
  } as StoredTool;
  store.tools.push(row);
  return row;
}

export interface EntrySpec {
  tool: StoredTool;
  rank: number;
  score?: unknown;
  factors?: Record<string, number>;
  previous?: number | null;
  extra?: Record<string, unknown>;
}

/** A per-list row as the publish path writes it (`ranking-generation.service.ts`). */
export function addSnapshot(s: {
  id: string;
  list: string;
  period: string;
  version?: string;
  current?: boolean;
  publishedAt?: string;
  entries: EntrySpec[];
}): StoredSnapshot {
  const at = new Date(s.publishedAt ?? `${s.period}-02T09:00:00Z`);
  const row: StoredSnapshot = {
    id: s.id,
    period: s.period,
    list: s.list,
    algorithm_version: s.version ?? "8.1",
    is_current: s.current ?? false,
    published_at: at,
    created_at: at,
    updated_at: at,
    data: s.entries.map((e) => ({
      tool_id: e.tool.id,
      tool_name: e.tool.name,
      tool_slug: e.tool.slug,
      rank: e.rank,
      ...(e.score === undefined ? {} : { score: e.score }),
      tier: "S",
      factor_scores: e.factors ?? {},
      category: e.tool.category,
      status: "active",
      movement:
        e.previous === undefined || e.previous === null
          ? { previous_position: null, change: 0, direction: "new" }
          : { previous_position: e.previous, change: e.previous - e.rank, direction: e.previous > e.rank ? "up" : e.previous < e.rank ? "down" : "same" },
      ...(e.extra ?? {}),
    })),
  };
  store.snapshots.push(row);
  return row;
}

const fail = () => {
  if (store.failing) throw new Error("fixture: read failed");
};
const copy = (s: StoredSnapshot): StoredSnapshot => ({ ...s, data: structuredClone(s.data) });
const byPeriodDesc = (a: StoredSnapshot, b: StoredSnapshot) => (a.period < b.period ? 1 : a.period > b.period ? -1 : 0);

export const RankingsRepositoryMock = {
  async getCurrentRankings(list = "combined") {
    fail();
    const row = store.snapshots.find((s) => s.is_current && s.list === list);
    return row ? copy(row) : null;
  },
  async getByPeriod(period: string, list = "combined") {
    fail();
    const row = store.snapshots.find((s) => s.period === period && s.list === list);
    return row ? copy(row) : null;
  },
  async getLatestBefore(period: string, list = "combined") {
    fail();
    const row = store.snapshots.filter((s) => s.list === list && s.period < period).sort(byPeriodDesc)[0];
    return row ? copy(row) : null;
  },
  async findAll() {
    fail();
    return store.snapshots.filter((s) => s.list === "combined").sort(byPeriodDesc).map(copy);
  },
  async findAllForList(list: string) {
    fail();
    return store.snapshots.filter((s) => s.list === list).sort(byPeriodDesc).map(copy);
  },
  async findById(id: string) {
    fail();
    if (!UUID_RE.test(id)) throw new Error(`fixture: invalid input syntax for type uuid: "${id}"`);
    const row = store.snapshots.find((s) => s.id === id);
    return row ? copy(row) : null;
  },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `ToolsRepository.mapDbToolToData`: JSONB spread over the columns, then db_id/kind/status/subcategory. */
function mapped(t: StoredTool): Record<string, unknown> & { id: string; slug: string; name: string; category: string; status: string } {
  return {
    id: (t.data["id"] as string) || t.id,
    slug: t.slug,
    name: t.name,
    category: t.category,
    company_id: undefined,
    info: t.data["info"] as Record<string, unknown> | undefined,
    tags: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...structuredClone(t.data),
    db_id: t.id,
    kind: t.kind,
    status: t.status,
    subcategory: t.subcategory,
  };
}

const byUuidOrDataId = (id: string) =>
  store.tools.find((t) => t.id.toLowerCase() === id.toLowerCase()) ?? store.tools.find((t) => t.data["id"] === id);

export class ToolsRepositoryMock {
  async findForRankingEntries(refs: ReadonlyArray<{ toolId?: unknown; toolSlug?: unknown }>) {
    fail();
    return refs.map((ref) => {
      const id = ref.toolId ? String(ref.toolId) : undefined;
      const slug = ref.toolSlug ? String(ref.toolSlug) : undefined;
      const row = (id !== undefined ? byUuidOrDataId(id) : undefined) ?? (slug !== undefined ? store.tools.find((t) => t.slug === slug) : undefined);
      return row ? mapped(row) : null;
    });
  }
  async findById(id: string) {
    fail();
    const row = byUuidOrDataId(id);
    return row ? mapped(row) : null;
  }
  async findBySlug(slug: string) {
    fail();
    const row = store.tools.find((t) => t.slug === slug);
    return row ? mapped(row) : null;
  }
  async findByIds(ids: string[]) {
    fail();
    return store.tools.filter((t) => ids.includes(t.id) || ids.includes(t.data["id"] as string)).map(mapped);
  }
  async findBySlugs(slugs: string[]) {
    fail();
    return store.tools.filter((t) => slugs.includes(t.slug)).map(mapped);
  }
  async findColumnStatuses(ids: string[]) {
    fail();
    return new Map(store.tools.filter((t) => ids.includes(t.id)).map((t) => [t.id, t.status] as [string, string]));
  }
  async findOpenWeightIds(ids: string[]) {
    fail();
    return new Set(store.tools.filter((t) => ids.includes(t.id) && t.openWeight).map((t) => t.id));
  }
  async findByStatus(status: string) {
    fail();
    return store.tools.filter((t) => t.status === status).map(mapped);
  }
  async findNewsCatalogueRows() {
    fail();
    return store.tools.map((t) => ({ ...mapped(t), status: t.status, kind: t.kind }));
  }
}

export const rankingsModule = () => ({ rankingsRepository: RankingsRepositoryMock });
export const toolsModule = () => ({ ToolsRepository: ToolsRepositoryMock });
