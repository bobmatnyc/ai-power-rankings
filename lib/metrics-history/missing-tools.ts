/**
 * Names the tools a part failed to record, with a failure class (#95).
 *
 * Why: the 2026-12-02 check failed pypi at 17/24 (71%) against a 90% floor but printed only
 *   counts, so nobody could tell which 7 tools to look at without a database read.
 * What: for a part under its floor, `classifyMissing` takes each eligible tool with no row
 *   for the date (slug and last month's package identifier, from `MISSING_QUERY`) and asks
 *   the public registry whether it answers now. The class is one of: 404 not found, HTTP
 *   <status>, network/timeout, no package mapping, registry answers now (the collection
 *   failure was transient, or the match was rejected), or not probed (github, vscode).
 *   Printed text is a fixed label, a status number, a slug and an identifier that passes
 *   `printable`; an error message from the probe is never printed. The probe is read-only
 *   (GET on pypi.org or registry.npmjs.org) and never affects the exit code.
 * Test: `tests/unit/metrics-missing-tools-95.test.ts`
 */

import type { CollectorPart } from "../metrics-collectors/registry";

/** One eligible tool the part did not record for the checked date. */
export interface MissingTool {
  part: string;
  slug: string;
  /** Last month's package name (pypi, npm) or extension id (vscode); null when none was stored. */
  identifier: string | null;
}

export type FailureClass =
  | { kind: "not_found" }
  | { kind: "http"; status: number }
  | { kind: "network" }
  | { kind: "no_mapping" }
  | { kind: "reachable" }
  | { kind: "not_probed" };

export interface DiagnosedTool extends MissingTool {
  failure: FailureClass;
}

/** Asks the registry about one identifier. Resolves to an HTTP status; rejects on a network error or timeout. */
export type RegistryProbe = (part: CollectorPart, identifier: string) => Promise<number>;

/** #95: at most this many missing tools per part are listed; the rest are counted. */
export const MISSING_LIST_LIMIT = 50;
const PROBE_CONCURRENCY = 5;
const PROBE_TIMEOUT_MS = 10_000;

/** Slugs and registry names are short and have no ':' or whitespace; anything else is not printed. */
const PRINTABLE = /^[A-Za-z0-9@][A-Za-z0-9._@/-]{0,99}$/;

/** The text when it is safe for a public log (no URL, credential or token shape), else a placeholder. */
export function printable(text: string | null): string {
  return text !== null && PRINTABLE.test(text) ? text : "[unprintable]";
}

/** The registry URL for a printable identifier, or null when the part has no probe or the name is unsafe. */
function probeUrl(part: CollectorPart, identifier: string): string | null {
  if (!PRINTABLE.test(identifier)) return null;
  if (part === "pypi") return `https://pypi.org/pypi/${encodeURIComponent(identifier)}/json`;
  if (part === "npm") return `https://registry.npmjs.org/${identifier.replace("/", "%2f")}`;
  return null;
}

/** The default probe: one GET with a 10 s timeout. */
export const fetchProbe: RegistryProbe = async (part, identifier) => {
  const url = probeUrl(part, identifier);
  if (url === null) throw new Error("no probe url");
  const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  await response.body?.cancel().catch(() => {});
  return response.status;
};

async function classifyOne(tool: MissingTool, probe: RegistryProbe): Promise<FailureClass> {
  const part = tool.part as CollectorPart;
  if (part === "github" || part === "vscode") return { kind: "not_probed" };
  if (tool.identifier === null || probeUrl(part, tool.identifier) === null) return { kind: "no_mapping" };
  try {
    const status = await probe(part, tool.identifier);
    if (status === 404) return { kind: "not_found" };
    if (status >= 200 && status < 300) return { kind: "reachable" };
    return { kind: "http", status: Math.trunc(status) };
  } catch {
    // The error text may hold a URL or a token; only the class is kept.
    return { kind: "network" };
  }
}

/** Diagnoses up to MISSING_LIST_LIMIT tools per part; never throws. */
export async function classifyMissing(missing: readonly MissingTool[], probe: RegistryProbe): Promise<DiagnosedTool[]> {
  const perPart = new Map<string, number>();
  const listed = missing.filter((tool) => {
    const n = (perPart.get(tool.part) ?? 0) + 1;
    perPart.set(tool.part, n);
    return n <= MISSING_LIST_LIMIT;
  });
  const out: DiagnosedTool[] = [];
  for (let i = 0; i < listed.length; i += PROBE_CONCURRENCY) {
    const batch = listed.slice(i, i + PROBE_CONCURRENCY);
    const failures = await Promise.all(batch.map((tool) => classifyOne(tool, probe)));
    batch.forEach((tool, j) => out.push({ ...tool, failure: failures[j] as FailureClass }));
  }
  return out;
}

export function failureLabel(failure: FailureClass): string {
  switch (failure.kind) {
    case "not_found":
      return "404 not found";
    case "http":
      return `HTTP ${failure.status} from the registry`;
    case "network":
      return "network/timeout";
    case "no_mapping":
      return "no package mapping";
    case "reachable":
      return "registry answers 200 now (transient failure at collection, or the match was rejected)";
    case "not_probed":
      return "not probed (no live check for this source)";
  }
}

/** Report lines for one part: a heading and one line per diagnosed tool. `total` counts all missing tools. */
export function renderMissingLines(part: string, diagnosed: readonly DiagnosedTool[], total: number): string[] {
  const mine = diagnosed.filter((d) => d.part === part);
  const lines = ["", `Missing tools, ${part} (${total} eligible not recorded):`];
  for (const d of mine) {
    const id = d.identifier === null ? "no identifier" : printable(d.identifier);
    lines.push(`  - ${printable(d.slug)} (${id}): ${failureLabel(d.failure)}`);
  }
  if (total > mine.length) lines.push(`  ... and ${total - mine.length} more`);
  return lines;
}
