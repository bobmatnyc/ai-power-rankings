/**
 * Count npm and VS Code figures from unlisted packages in a production copy (#610). READ-ONLY.
 *
 * Why: #610 criterion 4 asks an offline recompute to show that no figure from an unlisted
 *   package reaches the February 2027 scores. The check must run on a saved copy, with no
 *   database connection.
 * What: reads one JSON file shaped like `aipr-backups/<date>/production-copy-*.json`
 *   (`tools[]` with `slug` and `data`, `data` as an object or a JSON string; an optional
 *   `history[]` with `tool_slug`, `collected_date` and `metrics`), checks every npm and VS Code
 *   block against `lib/metrics-collectors/package-allowlist.json`, and prints
 *   `figures from unlisted packages: N` followed by one line per offending block
 *   (slug, source, package, figures, where). It writes nothing.
 *   Exit 0: report printed. Exit 1: no file argument, or an unreadable file.
 * Test: `tests/unit/report-unlisted-packages-610.test.ts`
 *
 * Run: npx tsx scripts/report-unlisted-packages.ts /path/to/production-copy.json
 */

import { readFileSync } from "node:fs";
import {
  findUnlistedHistoryBlocks,
  findUnlistedPackageBlocks,
  type PackageGateHistoryRow,
  type PackageGateTool,
  type UnlistedPackageBlock,
} from "../lib/metrics-collectors/package-allowlist";

function record(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/** PURE: the report text for a parsed production copy. */
export function reportUnlistedPackages(copy: unknown): { figures: number; blocks: UnlistedPackageBlock[]; text: string } {
  const root = record(copy);
  if (!root || !Array.isArray(root["tools"])) throw new Error("the file has no tools array");
  const tools: PackageGateTool[] = root["tools"].map((t: Record<string, unknown>) => ({ slug: String(t["slug"]), data: record(t["data"]) }));
  const history: PackageGateHistoryRow[] = Array.isArray(root["history"])
    ? root["history"].map((r: Record<string, unknown>) => ({
        ...(typeof r["tool_slug"] === "string" ? { toolSlug: r["tool_slug"] } : {}),
        collectedDate: String(r["collected_date"]),
        metrics: record(r["metrics"]) ?? {},
      }))
    : [];
  const blocks = [...findUnlistedPackageBlocks(tools), ...findUnlistedHistoryBlocks(history)];
  const figures = blocks.reduce((n, b) => n + b.figures, 0);
  const lines = [
    `figures from unlisted packages: ${figures}`,
    `blocks from unlisted packages: ${blocks.length} (tools checked: ${tools.length}, history rows checked: ${history.length})`,
    ...blocks.map((b) => `  ${b.slug}\t${b.source}\t${b.packageId ?? "(no package named)"}\tfigures=${b.figures}\t${b.where}`),
  ];
  return { figures, blocks, text: lines.join("\n") };
}

if (process.argv[1]?.endsWith("report-unlisted-packages.ts")) {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: npx tsx scripts/report-unlisted-packages.ts <production-copy.json>");
    process.exit(1);
  }
  try {
    console.log(reportUnlistedPackages(JSON.parse(readFileSync(path, "utf8"))).text);
  } catch (error) {
    console.error(`report failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
