/**
 * Output schemas and field meanings of the semantic API v1 (ai-T25).
 *
 * Why: the catalogue publishes each operation's output schema, tests validate every
 *   response against it, and the TypeScript types come from it, so there is one
 *   definition of each record. Field meaning is stated here once (`describe`).
 * What: zod schemas for the snapshot, entry, factor, tie, change and evidence records and
 *   one response schema per operation; `z.infer` types for the code. Version rule: fields
 *   may be added inside v1; removing one or changing its meaning is v2.
 * Test: `tests/unit/semantic-catalogue-t25.test.ts` (every schema converts to JSON Schema),
 *   `tests/unit/semantic-api-t25.test.ts` (responses parse).
 */
import { z } from "zod";

const int = () => z.number().int();
const links = z.record(z.string(), z.string()).describe("Typed links: relation name -> relative href.");

export const TieRuleSchema = z.object({
  name: z.enum(["v7.10-position-then-tool-id", "slug-asc", "unknown"]),
  source: z.literal("inferred_from_algorithm_version"),
  description: z.string(),
});

export const SnapshotSchema = z.object({
  id: z.string().describe("Snapshot id (rankings row UUID). A republish of the period replaces it."),
  list: z.enum(["harness", "model", "productivity"]),
  period: z.string().describe("YYYY-MM"),
  publishedAt: z.string().nullable(),
  isCurrent: z.boolean(),
  profileSet: z.string().describe("Scoring profile set the snapshot was published with, e.g. v8.1."),
  algorithmVersion: z.string().describe("The stored algorithm_version string, as written."),
  tieRule: TieRuleSchema,
  supersedes: z.null().describe("Not recorded in v1 (always null)."),
  engine: z.object({ recorded: z.literal(false), note: z.string() }),
  storedEntryCount: int().describe("Entries stored in the snapshot, before board-view rules."),
});

export const MovementSchema = z.object({
  previousRank: int().nullable(),
  rankChange: int().describe("previousRank - rank; positive = moved up; 0 when previousRank is null."),
  direction: z.enum(["up", "down", "same", "new"]),
});

export const EntrySchema = z.object({
  toolId: z.string().describe("Stable tool id (tools.id UUID); a rename keeps it."),
  slug: z.string(),
  name: z.string(),
  rank: int().describe("Board-view rank, 1 = best: what the site shows (current visibility rules, renumbered)."),
  publishedRank: int().nullable().describe("Rank as stored at publication; null when not stored."),
  score: z.number().nullable().describe("This tool's own overall score, 0-100, exactly as stored; null when not stored."),
  scoreStatus: z.enum(["stored", "missing"]),
  tier: z.string(),
  movement: MovementSchema,
  reconstructed: z.boolean().describe("True when the stored row was reconstructed, not scored live."),
});

export const FactorValueSchema = z.union([
  z.object({ status: z.literal("stored"), value: z.number() }),
  z.object({ status: z.literal("missing"), value: z.null(), reason: z.literal("not_in_snapshot") }),
]);

export const FactorsSchema = z.object({
  basis: z.literal("factor_scores_only").describe("Stored factor scores only; underlying observations are not in a snapshot."),
  observations: z.literal("unavailable"),
  dataCompleteness: z.literal("unavailable"),
  values: z.record(z.string(), FactorValueSchema).describe("One value per engine factor key. A stored 0 is a value; an absent key is missing."),
});

export const TieSchema = z.object({
  toolId: z.string(),
  slug: z.string(),
  name: z.string(),
  rank: int(),
  score: z.number(),
});

const page = <T extends z.ZodType>(item: T) => z.object({ apiVersion: z.literal("1"), items: z.array(item), nextCursor: z.string().nullable() });

export const ListBoardSchema = z.object({
  list: z.enum(["harness", "model", "productivity"]),
  slug: z.string(),
  path: z.string(),
  toolKind: z.string(),
  entryCount: int(),
  indexable: z.boolean(),
  tierScheme: z.enum(["standard", "thirds"]),
  provisional: z.object({ value: z.boolean(), note: z.string().nullable() }),
  metricsPending: z.boolean(),
  visible: z.boolean().describe("Whether the site shows this list's page; a hidden list is still served here."),
  currentSnapshot: SnapshotSchema.nullable(),
  links,
});

export const ToolMatchSchema = z.object({
  toolId: z.string(),
  slug: z.string(),
  name: z.string(),
  kind: z.string(),
  list: z.enum(["harness", "model", "productivity"]).nullable(),
  status: z.string(),
  matchedBy: z.enum(["id", "slug", "name", "alias", "former_name", "former_slug"]),
  resolvedFrom: z.object({ via: z.enum(["redirect", "alias", "former_name", "former_slug"]), value: z.string() }).nullable(),
  links,
});

export const ObservationSchema = z.object({
  id: z.string(),
  list: z.string(),
  period: z.string(),
  publishedAt: z.string().nullable(),
  profileSet: z.string(),
  present: z.boolean().describe("Whether the tool is on this snapshot's board."),
  score: z.number().nullable(),
  rank: int().nullable(),
  publishedRank: int().nullable(),
  tier: z.string().nullable(),
});

export const PeerSchema = z.object({
  toolId: z.string(),
  name: z.string(),
  before: z.object({ rank: int(), score: z.number().nullable() }).nullable(),
  after: z.object({ rank: int(), score: z.number().nullable() }).nullable(),
});

const record = z.record(z.string(), z.unknown());
const rows = z.array(record);
const namedTool = z.looseObject({ slug: z.string(), name: z.string() });
const publicRead = <T extends z.ZodRawShape>(fields: T) => z.looseObject({ apiVersion: z.literal("1"), ...fields });

export const ResponseSchemas = {
  get_current_board: publicRead({ list: z.string(), openWeightOnly: z.boolean(), snapshotId: z.string().nullable(), period: z.string().nullable(),
    header: z.object({ version: z.string(), publishedAt: z.string().nullable() }),
    meta: record, entries: z.array(EntrySchema), rankings: z.array(z.looseObject({ rank: int(), tool: namedTool })), links }),
  get_tool_profile: publicRead({ slug: z.string(), list: z.string().nullable(), verdict: z.string().nullable(),
    standing: z.looseObject({ kind: z.enum(["unavailable", "unranked", "ranked"]) }),
    change: z.looseObject({ kind: z.enum(["unavailable", "unranked", "no-history", "new", "moved"]) }),
    alternatives: z.array(namedTool).nullable(), links }),
  get_trends: publicRead({ list: z.string(), periods: z.array(z.string()), tools: rows, chart_data: rows, period_sources: rows, metadata: record }),
  list_tools: publicRead({ tools: z.array(namedTool) }),
  get_tool_details: publicRead({ tool: namedTool, ranking: record.nullable(), metrics: record }),
  recent_tools: publicRead({ tools: z.array(namedTool), count: int() }),
  list_news: publicRead({ news: rows, total: int(), hasMore: z.boolean() }),
  recent_news: publicRead({ news: rows, total: int(), days: int() }),
  get_article: publicRead({ article: record, tools: rows.nullable() }),
  get_updates: publicRead({ feed: rows, days: int(), _sources: record, _degraded: z.boolean() }),
  get_summary: publicRead({ summary: record }),
  get_editorial: publicRead({ summary: record }),
  list_boards: z.object({ apiVersion: z.literal("1"), items: z.array(ListBoardSchema) }),
  find_tool: page(ToolMatchSchema).extend({ ambiguous: z.boolean(), total: int() }),
  list_snapshots: page(SnapshotSchema),
  get_current_snapshot: z.object({ apiVersion: z.literal("1"), snapshot: SnapshotSchema, links }),
  list_entries: page(EntrySchema).extend({ snapshot: SnapshotSchema, entryCount: int(), basis: z.literal("board_view_current_rules"), links }),
  get_entry: z.object({
    apiVersion: z.literal("1"),
    snapshot: SnapshotSchema,
    entry: EntrySchema,
    peers: z.object({ aheadCount: int(), behindCount: int(), entryCount: int() }),
    ties: z.array(TieSchema).describe("Other entries with an identical stored score; published order kept."),
    tieNote: z.string().nullable(),
    factors: FactorsSchema,
    basis: z.literal("board_view_current_rules"),
    links,
  }),
  get_method: z.object({
    apiVersion: z.literal("1"),
    snapshot: SnapshotSchema,
    profileSet: z.string(),
    profile: z.string().nullable(),
    status: z.enum(["legacy", "active", "staged", "unknown_profile_set"]),
    frozen: z.boolean().nullable(),
    weights: z.record(z.string(), z.number()).nullable().describe("Factor weights as fractions of the declared total."),
    declaredTotal: z.number().nullable(),
    provisional: z.object({ value: z.boolean(), note: z.string().nullable(), publicNote: z.boolean() }),
    scale: z.literal("0-100"),
    rankOrder: z.literal("1 = best"),
    tierScheme: z.enum(["standard", "thirds"]),
    tieRule: TieRuleSchema,
    engine: z.object({ recorded: z.literal(false), note: z.string() }),
    factorKeys: z.array(z.string()),
    links,
  }),
  compare_rank: z.object({
    apiVersion: z.literal("1"),
    changeId: z.string(),
    toolId: z.string(),
    list: z.string(),
    status: z.enum(["compared", "new_entrant", "dropped", "list_changed"]),
    from: ObservationSchema,
    to: ObservationSchema,
    scoreDelta: z.number().nullable().describe("to.score - from.score; null when the method changed, the list changed, or a side is absent."),
    placesGained: int().nullable().describe("from.rank - to.rank; positive = moved up; null unless status is compared."),
    methodChanged: z.boolean(),
    methodNote: z.string().nullable(),
    ties: z.object({ from: z.array(TieSchema), to: z.array(TieSchema) }),
    basis: z.literal("board_view_current_rules"),
    links,
  }),
  get_evidence: z.object({
    apiVersion: z.literal("1"),
    changeId: z.string(),
    status: z.enum(["compared", "new_entrant", "dropped", "list_changed"]),
    from: ObservationSchema,
    to: ObservationSchema,
    placesGained: int().nullable(),
    scoreDelta: z.number().nullable(),
    methodChanged: z.boolean(),
    aheadBefore: z.array(PeerSchema).nullable(),
    aheadAfter: z.array(PeerSchema).nullable(),
    crossings: z.array(PeerSchema.extend({ direction: z.enum(["passed_tool", "passed_by_tool"]) })),
    joinedAhead: z.array(PeerSchema.extend({ reason: z.enum(["passed_tool", "new_on_board"]) })),
    leftAhead: z.array(PeerSchema.extend({ reason: z.enum(["passed_by_tool", "left_board"]) })),
    reconciliation: z
      .object({ placesGained: int(), leftAheadCount: int(), joinedAheadCount: int(), rule: z.string() })
      .nullable(),
    ties: z.object({ from: z.array(TieSchema), to: z.array(TieSchema), note: z.string() }),
    peerCoverage: z.literal("complete"),
    factors: z.object({ from: FactorsSchema.nullable(), to: FactorsSchema.nullable(), deltas: z.record(z.string(), z.number().nullable()) }),
    factorHistory: z.literal("unavailable"),
    checks: z.object({ ok: z.literal(true), passed: z.array(z.string()) }),
    basis: z.literal("board_view_current_rules"),
    links,
  }),
} as const;

export type Snapshot = z.infer<typeof SnapshotSchema>;
export type Entry = z.infer<typeof EntrySchema>;
export type Factors = z.infer<typeof FactorsSchema>;
export type Tie = z.infer<typeof TieSchema>;
export type TieRule = z.infer<typeof TieRuleSchema>;
export type Observation = z.infer<typeof ObservationSchema>;
export type Peer = z.infer<typeof PeerSchema>;
export type OperationName = keyof typeof ResponseSchemas;
