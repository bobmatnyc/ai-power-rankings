/**
 * Failure-class counts for the tools a part failed to record (#95).
 *
 * Why: the 2026-12-02 check failed pypi at 17 of 24 (71%) and printed only that ratio, so
 *   nobody could tell a registry outage from stale package names. The job log is public
 *   and the history is private, so the report may not name a tool, slug, id or package.
 * What: for a part under its floor, `summarizeMissing` takes each eligible tool with no row
 *   for the date (last month's package identifier, from `MISSING_QUERY`), asks the public
 *   registry whether it answers now, and counts the answers by class: 404 not found, HTTP
 *   non-404, network/timeout, no package mapping, registry 200 now (the collection failure
 *   was transient, or the match was rejected). Parts with no probe (github, vscode) and
 *   tools beyond the per-part cap count as `not probed`. The identifier is used only to build
 *   the probe URL and is never printed; neither is a probe error message. The probe is
 *   read-only (one GET on pypi.org or registry.npmjs.org, no retry) and never affects the exit code.
 * Test: `tests/unit/metrics-missing-tools-95.test.ts`
 */

import type { CollectorPart } from "../metrics-collectors/registry";

/** #184: parts with no registry probe (github, vscode, and the open-weight huggingface key) count as not probed. */
const UNPROBED_PARTS: readonly string[] = ["github", "vscode", "huggingface"];

/** One eligible tool the part did not record for the checked date. */
export interface MissingTool {
  part: string;
  /** Last month's package name (pypi, npm) or extension id (vscode); null when none was stored. */
  identifier: string | null;
}

export const FAILURE_CLASSES = ["not_found", "http", "network", "no_mapping", "reachable", "not_probed"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** Per part: missing tools in all, and how many fell in each class. */
export interface MissingSummary {
  total: number;
  counts: Record<FailureClass, number>;
}

/** Asks the registry about one identifier. Resolves to an HTTP status; rejects on a network error or timeout. */
export type RegistryProbe = (part: CollectorPart, identifier: string) => Promise<number>;

/** #95: at most this many missing tools per part are probed; the rest count as not probed. */
export const MISSING_PROBE_LIMIT = 50;
const PROBE_CONCURRENCY = 5;
const PROBE_TIMEOUT_MS = 10_000;

/** A plain package name: no ':' or whitespace, so a URL or a credential never reaches a probe URL. */
const PLAIN_NAME = /^[A-Za-z0-9@][A-Za-z0-9._@/-]{0,99}$/;

function probeUrl(part: CollectorPart, identifier: string): string | null {
  if (!PLAIN_NAME.test(identifier)) return null;
  if (part === "pypi") return `https://pypi.org/pypi/${encodeURIComponent(identifier)}/json`;
  if (part === "npm") return `https://registry.npmjs.org/${identifier.replace("/", "%2f")}`;
  return null;
}

/** The default probe: one GET, a 10 s timeout, no retry. */
export const fetchProbe: RegistryProbe = async (part, identifier) => {
  const url = probeUrl(part, identifier);
  if (url === null) throw new Error("no probe url");
  const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  await response.body?.cancel().catch(() => {});
  return response.status;
};

async function classifyOne(tool: MissingTool, probe: RegistryProbe): Promise<FailureClass> {
  const part = tool.part as CollectorPart;
  if (UNPROBED_PARTS.includes(part)) return "not_probed";
  if (tool.identifier === null || probeUrl(part, tool.identifier) === null) return "no_mapping";
  try {
    const status = await probe(part, tool.identifier);
    if (status === 404) return "not_found";
    if (status >= 200 && status < 300) return "reachable";
    return "http";
  } catch {
    // The error text may hold a URL or a token; only the class is kept.
    return "network";
  }
}

/** Counts the missing tools per part and class; probes at most MISSING_PROBE_LIMIT per part. Never throws. */
export async function summarizeMissing(
  missing: readonly MissingTool[],
  probe: RegistryProbe
): Promise<Record<string, MissingSummary>> {
  const summary: Record<string, MissingSummary> = {};
  const probed: MissingTool[] = [];
  for (const tool of missing) {
    const entry = (summary[tool.part] ??= {
      total: 0,
      counts: { not_found: 0, http: 0, network: 0, no_mapping: 0, reachable: 0, not_probed: 0 },
    });
    entry.total++;
    if (entry.total <= MISSING_PROBE_LIMIT) probed.push(tool);
    else entry.counts.not_probed++;
  }
  for (let i = 0; i < probed.length; i += PROBE_CONCURRENCY) {
    const batch = probed.slice(i, i + PROBE_CONCURRENCY);
    const classes = await Promise.all(batch.map((tool) => classifyOne(tool, probe)));
    batch.forEach((tool, j) => {
      (summary[tool.part] as MissingSummary).counts[classes[j] as FailureClass]++;
    });
  }
  return summary;
}

const LABELS: Record<FailureClass, string> = {
  not_found: "404 not found",
  http: "HTTP non-404",
  network: "network/timeout",
  no_mapping: "no package mapping",
  reachable: "registry 200 now",
  not_probed: "not probed",
};

/** One report line: `  pypi missing 7: 404 not found=2, ...`. Counts only. */
export function renderMissingLine(part: string, summary: MissingSummary): string {
  const probed = !UNPROBED_PARTS.includes(part);
  const classes = probed
    ? FAILURE_CLASSES.filter((c) => c !== "not_probed" || summary.counts.not_probed > 0)
    : (["not_probed"] as const);
  const detail = classes.map((c) => `${LABELS[c]}=${summary.counts[c]}`).join(", ");
  return `  ${part} missing ${summary.total}: ${detail}`;
}
