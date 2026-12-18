/**
 * Semantic API v1 `find_tool` (ai-T25).
 *
 * Why: every other operation takes a stable `toolId`, but a caller starts from a name or a
 *   slug. `tools.name` is not unique, and the news catalogue (`buildToolCatalogue`) keeps
 *   only the first row of a duplicate key; a resolver that silently picks one tool gives a
 *   caller another tool's rank. R9: every candidate is returned and flagged.
 * What: matches the tools table by `toolId` (row UUID), `slug`, or `name` (trimmed,
 *   case-insensitive; a name equal to a slug also matches that slug). Former slugs resolve
 *   through the signed URL table's 308 rows, former names through `FORMER_NAMES`, aliases
 *   through the owner-ruled `TOOL_ALIASES`; nothing is fuzzy. A `redirect` row resolves to the
 *   active row it redirects to (`resolvedFrom.via: "redirect"`). Exact matches come before
 *   former-name and alias matches; a tool appears once. `ambiguous` is true when more than
 *   one tool matches. No match is 200 with no items. The catalogue read is cached 300 s
 *   under the `tools` and `rankings` tags.
 * Test: `tests/unit/semantic-api-t25.test.ts`.
 */
import { unstable_cache } from "next/cache";
import { ToolsRepository } from "@/lib/db/repositories/tools.repository";
import { FORMER_NAMES } from "@/lib/news-tool-resolver";
import { listOfTool, type RankingList } from "@/lib/rankings/lists";
import { resolveTableRedirect } from "@/lib/seo/url-table";
import { semanticLinks } from "@/lib/semantic/links";
import { pageOf } from "@/lib/semantic/tokens";
import { TOOL_ALIASES } from "@/lib/services/tool-mention-aliases";

interface CatalogueRow {
  toolId: string;
  slug: string;
  name: string;
  kind: string;
  status: string;
  list: RankingList | null;
  redirectTo: string | null;
}

type MatchedBy = "id" | "slug" | "name" | "alias" | "former_name" | "former_slug";
type Via = "redirect" | "alias" | "former_name" | "former_slug";

const readCatalogue = unstable_cache(
  async (): Promise<CatalogueRow[]> =>
    (await new ToolsRepository().findNewsCatalogueRows())
      .filter((t) => typeof t.slug === "string" && typeof t.name === "string")
      .map((t) => ({
        toolId: String(t["db_id"] ?? t.id),
        slug: t.slug,
        name: t.name,
        kind: t.kind,
        status: t.status,
        list: listOfTool(t.kind, t["modality"]),
        redirectTo: typeof t["redirect_to"] === "string" ? (t["redirect_to"] as string) : null,
      })),
  ["semantic-tool-catalogue", "v1"],
  { revalidate: 300, tags: ["tools", "rankings"] }
);

const norm = (value: string) => value.trim().toLowerCase();
const MAX_REDIRECT_HOPS = 5;

/** The row a match stands for: itself, or the active row a redirect row leads to; null for a dead redirect. */
function resolveRedirect(row: CatalogueRow, bySlug: Map<string, CatalogueRow>): CatalogueRow | null {
  let current: CatalogueRow | undefined = row;
  for (let hop = 0; current && hop <= MAX_REDIRECT_HOPS; hop++) {
    if (current.status !== "redirect") return current;
    current = current.redirectTo ? bySlug.get(current.redirectTo) : undefined;
  }
  return null;
}

/** The slug a former slug 308s to in the signed URL table, if any. */
function formerSlugTarget(slug: string): string | null {
  const destination = resolveTableRedirect(`/en/tools/${slug}`);
  const match = destination?.match(/^\/en\/tools\/([^/?#]+)$/);
  return match && match[1] !== slug ? match[1]! : null;
}

export function matchTools(
  rows: readonly CatalogueRow[],
  query: { toolId?: string; slug?: string; name?: string }
): Array<{ row: CatalogueRow; matchedBy: MatchedBy; resolvedFrom: { via: Via; value: string } | null }> {
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const raw: Array<{ row: CatalogueRow; matchedBy: MatchedBy; via: { via: Via; value: string } | null }> = [];
  const add = (found: CatalogueRow[], matchedBy: MatchedBy, via: { via: Via; value: string } | null = null) =>
    found.forEach((row) => raw.push({ row, matchedBy, via }));

  if (query.toolId) add(rows.filter((r) => r.toolId.toLowerCase() === query.toolId!.toLowerCase()), "id");
  for (const key of [query.slug, query.name].filter((v): v is string => !!v).map(norm)) {
    add(rows.filter((r) => r.slug === key), "slug");
  }
  if (query.slug) {
    const target = formerSlugTarget(norm(query.slug));
    if (target) add(rows.filter((r) => r.slug === target), "former_slug", { via: "former_slug", value: norm(query.slug) });
  }
  if (query.name) {
    const key = norm(query.name);
    add(rows.filter((r) => norm(r.name) === key), "name");
    for (const former of FORMER_NAMES.filter((f) => norm(f.name) === key)) {
      add(rows.filter((r) => r.slug === former.slug), "former_name", { via: "former_name", value: query.name.trim() });
    }
    const alias = TOOL_ALIASES[key];
    if (alias) {
      add(rows.filter((r) => norm(r.name) === norm(alias) || r.slug === alias), "alias", { via: "alias", value: query.name.trim() });
    }
  }

  const seen = new Set<string>();
  const out: ReturnType<typeof matchTools> = [];
  for (const { row, matchedBy, via } of raw) {
    const target = resolveRedirect(row, bySlug);
    if (!target || seen.has(target.toolId)) continue;
    seen.add(target.toolId);
    out.push({ row: target, matchedBy, resolvedFrom: via ?? (target !== row ? { via: "redirect", value: row.slug } : null) });
  }
  return out;
}

export async function findTool(input: {
  toolId?: string;
  slug?: string;
  name?: string;
  list?: RankingList;
  limit: number;
  query: Record<string, string>;
}) {
  const matches = matchTools(await readCatalogue(), input).filter((m) => !input.list || m.row.list === input.list);
  const items = matches.map(({ row, matchedBy, resolvedFrom }) => ({
    toolId: row.toolId,
    slug: row.slug,
    name: row.name,
    kind: row.kind,
    list: row.list,
    status: row.status,
    matchedBy,
    resolvedFrom,
    links: row.list ? semanticLinks.list(row.list) : {},
  }));
  // ai-T25 (R9): a non-unique name returns every candidate; the caller chooses by toolId.
  return { ambiguous: items.length > 1, total: items.length, ...pageOf(items, "tools", input.query, input.limit) };
}
