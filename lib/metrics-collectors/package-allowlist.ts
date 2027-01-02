/**
 * The approved npm package and VS Code extension per tool (#610).
 *
 * Why: the collectors found packages by search and guessed names, so a tool could be
 *   credited with another vendor's package, and the dated history kept that match as the
 *   newest row. Only a reviewed package may feed a score.
 * What: `package-allowlist.json` names, per tool slug and source, the approved package id or
 *   "none". A tool or source with no entry is "none". `listedPackage` reads it, `isListedPackage`
 *   compares an id (VS Code ids case-insensitively, npm names exactly), `blockPackageId` reads
 *   the id a stored block names (a tools.data block or a history leaf block).
 *   `withListedPackagesOnly` drops every unlisted npm or VS Code block from a tool's stored data;
 *   `findUnlistedPackageBlocks` and `findUnlistedHistoryBlocks` report the same blocks without
 *   changing anything, for an offline recompute ("figures from unlisted packages: N").
 * Test: `tests/unit/package-allowlist-610.test.ts`, `tests/unit/package-allowlist-regression-610.test.ts`
 */

import allowListFile from "./package-allowlist.json";

/** The sources the allow-list governs. PyPI and GitHub are outside it. */
export const PACKAGE_SOURCES = ["npm", "vscode"] as const;
export type PackageSource = (typeof PACKAGE_SOURCES)[number];

/** The key a collected block stores its package id under. */
export const PACKAGE_ID_KEYS: Record<PackageSource, string> = { npm: "package_name", vscode: "extension_id" };

/** The numeric figures of each source, the ones scoring can read. */
const FIGURE_KEYS: Record<PackageSource, readonly string[]> = {
  npm: ["downloads_last_month", "downloads_last_week", "dependencies_count"],
  vscode: ["installs", "rating", "ratings_count"],
};

/** Legacy top-level figures that name no package; data completeness still reads them. */
const LEGACY_FIGURE_KEYS: Record<PackageSource, string> = { npm: "npm_downloads", vscode: "vscode_installs" };

/** slug -> source -> approved id; null is "none". */
export type PackageAllowList = ReadonlyMap<string, Readonly<Record<PackageSource, string | null>>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses the allow-list file shape `{ tools: { [slug]: { npm: { package }, vscode: { package } } } }`.
 * Throws on any other shape, so a broken file fails the run instead of admitting every package.
 */
export function parsePackageAllowList(file: unknown): PackageAllowList {
  if (!isRecord(file) || !isRecord(file["tools"])) throw new Error("package allow-list has no tools object");
  const list = new Map<string, Record<PackageSource, string | null>>();
  for (const [slug, entry] of Object.entries(file["tools"])) {
    if (!isRecord(entry)) throw new Error(`package allow-list entry ${slug} is not an object`);
    const sources = {} as Record<PackageSource, string | null>;
    for (const source of PACKAGE_SOURCES) {
      const named = isRecord(entry[source]) ? entry[source]["package"] : undefined;
      if (typeof named !== "string" || named.trim() === "") {
        throw new Error(`package allow-list entry ${slug}.${source} has no package (use "none")`);
      }
      sources[source] = named === "none" ? null : named;
    }
    list.set(slug, sources);
  }
  return list;
}

/** The checked-in allow-list. */
export const PACKAGE_ALLOWLIST: PackageAllowList = parsePackageAllowList(allowListFile);

/** The approved id for `slug` and `source`; null when the entry is "none" or absent. */
export function listedPackage(slug: string, source: PackageSource, list: PackageAllowList = PACKAGE_ALLOWLIST): string | null {
  return list.get(slug)?.[source] ?? null;
}

/** True when `id` is the approved id. VS Code ids compare case-insensitively, npm names exactly. */
export function isListedPackage(
  slug: string,
  source: PackageSource,
  id: unknown,
  list: PackageAllowList = PACKAGE_ALLOWLIST
): boolean {
  const listed = listedPackage(slug, source, list);
  if (listed === null || typeof id !== "string") return false;
  return source === "vscode" ? listed.toLowerCase() === id.toLowerCase() : listed === id;
}

/** The id a block names: a plain value (tools.data) or a `{ value }` leaf (history); undefined when none. */
export function blockPackageId(source: PackageSource, block: unknown): string | undefined {
  if (!isRecord(block)) return undefined;
  const raw = block[PACKAGE_ID_KEYS[source]];
  const id = isRecord(raw) ? raw["value"] : raw;
  return typeof id === "string" ? id : undefined;
}

/** The two places a tool's stored data keeps collector blocks: `data.metrics` and `data.info.metrics`. */
function metricContainers(data: Record<string, unknown>): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [];
  if (isRecord(data["metrics"])) containers.push(data["metrics"]);
  const info = data["info"];
  if (isRecord(info)) {
    if (isRecord(info["metrics"])) containers.push(info["metrics"]);
  }
  return containers;
}

/** One stored block, or legacy figure, that is not the approved package. */
export interface UnlistedPackageBlock {
  slug: string;
  source: PackageSource;
  /** The id the block names; null for a block or legacy figure that names none. */
  packageId: string | null;
  /** Numeric figures the block carries, the count a recompute reports. */
  figures: number;
  where: string;
}

function countFigures(source: PackageSource, block: Record<string, unknown>): number {
  return FIGURE_KEYS[source].filter((key) => {
    const raw = block[key];
    const value = isRecord(raw) ? raw["value"] : raw;
    return typeof value === "number";
  }).length;
}

function unlistedInData(slug: string, data: Record<string, unknown>, list: PackageAllowList): UnlistedPackageBlock[] {
  const found: UnlistedPackageBlock[] = [];
  metricContainers(data).forEach((container, index) => {
    const where = index === 0 && isRecord(data["metrics"]) ? "data.metrics" : "data.info.metrics";
    for (const source of PACKAGE_SOURCES) {
      const block = container[source];
      if (block === undefined) continue;
      const id = blockPackageId(source, block);
      if (isListedPackage(slug, source, id, list)) continue;
      found.push({ slug, source, packageId: id ?? null, figures: isRecord(block) ? countFigures(source, block) : 0, where: `${where}.${source}` });
    }
  });
  for (const source of PACKAGE_SOURCES) {
    const key = LEGACY_FIGURE_KEYS[source];
    if (data[key] !== undefined) found.push({ slug, source, packageId: null, figures: 1, where: `data.${key}` });
  }
  return found;
}

/** The tool shape the gate needs. */
export interface PackageGateTool {
  slug: string;
  data: Record<string, unknown> | null;
}

/**
 * PURE: `tool` with every unlisted npm or VS Code block removed from its stored data.
 *
 * Postcondition: every `npm` / `vscode` block left in `data.metrics` and `data.info.metrics`
 * names the listed package, and no legacy `npm_downloads` / `vscode_installs` figure is left.
 * A tool with nothing to drop is returned by reference; otherwise a clone. Never mutates `tool`.
 */
export function withListedPackagesOnly<T extends PackageGateTool>(tool: T, list: PackageAllowList = PACKAGE_ALLOWLIST): T {
  if (!isRecord(tool.data) || unlistedInData(tool.slug, tool.data, list).length === 0) return tool;
  const cloned = structuredClone(tool);
  const data = cloned.data as Record<string, unknown>;
  for (const container of metricContainers(data)) {
    for (const source of PACKAGE_SOURCES) {
      if (container[source] !== undefined && !isListedPackage(cloned.slug, source, blockPackageId(source, container[source]), list)) {
        delete container[source];
      }
    }
  }
  for (const source of PACKAGE_SOURCES) delete data[LEGACY_FIGURE_KEYS[source]];
  return cloned;
}

/** Report-only: every unlisted block in the tools' stored data. */
export function findUnlistedPackageBlocks(
  tools: readonly PackageGateTool[],
  list: PackageAllowList = PACKAGE_ALLOWLIST
): UnlistedPackageBlock[] {
  return tools.flatMap((tool) => (isRecord(tool.data) ? unlistedInData(tool.slug, tool.data, list) : []));
}

/** A history row as the allow-list check reads it. */
export interface PackageGateHistoryRow {
  toolSlug?: string;
  collectedDate: string;
  metrics: Record<string, unknown>;
}

/** True when a history row's `source` block names the listed package for the row's tool. */
export function isListedHistoryBlock(
  row: Pick<PackageGateHistoryRow, "toolSlug">,
  source: PackageSource,
  block: unknown,
  list: PackageAllowList = PACKAGE_ALLOWLIST
): boolean {
  // #610: a row without its slug cannot be checked, so it counts as "none".
  return typeof row.toolSlug === "string" && isListedPackage(row.toolSlug, source, blockPackageId(source, block), list);
}

/** Report-only: every npm or VS Code history block that is not the listed package. */
export function findUnlistedHistoryBlocks(
  rows: readonly PackageGateHistoryRow[],
  list: PackageAllowList = PACKAGE_ALLOWLIST
): UnlistedPackageBlock[] {
  const found: UnlistedPackageBlock[] = [];
  for (const row of rows) {
    if (!isRecord(row.metrics)) continue;
    for (const source of PACKAGE_SOURCES) {
      const block = row.metrics[source];
      if (block === undefined || isListedHistoryBlock(row, source, block, list)) continue;
      found.push({
        slug: row.toolSlug ?? "(unknown)",
        source,
        packageId: blockPackageId(source, block) ?? null,
        figures: isRecord(block) ? countFigures(source, block) : 0,
        where: `history ${row.collectedDate}.${source}`,
      });
    }
  }
  return found;
}
