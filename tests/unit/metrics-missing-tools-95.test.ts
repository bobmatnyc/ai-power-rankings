/**
 * #95: the metrics-history check counts the tools a part under its floor is missing, by failure class.
 *
 * Why: the 2026-12-02 run failed pypi at 17 of 24 (71%) and gave no way to tell an outage from
 *   stale package names. The job log is public, so the report carries class counts only.
 * What: drives `summarizeMissing`, `renderMetricsHistoryReport` and `executeCheck` with a fake
 *   database and a fake registry probe (no network, no database). One fixture per failure class,
 *   the exit code, and the negative: distinctive slugs and package names never reach stdout,
 *   stderr or an error, and neither do a credentialed URL or a token.
 * Test: `npx vitest run tests/unit/metrics-missing-tools-95.test.ts`
 */

import { describe, expect, it } from "vitest";
import { COLLECTOR_PARTS, SHARD_COUNTS } from "../../lib/metrics-collectors/registry";
import { type LedgerRow } from "../../lib/metrics-history/check-report";
import {
  MISSING_PROBE_LIMIT,
  type MissingTool,
  type RegistryProbe,
  summarizeMissing,
} from "../../lib/metrics-history/missing-tools";
import { executeCheck, type RunReadOnly } from "../../scripts/check-metrics-history";

const CONN = "postgres://user:pw@db.invalid/x";
const TOKEN = "ghp_SECRET_TOKEN_123";
// Distinctive names the fixtures carry; none may reach the output.
const SLUG = "zz-private-tool-slug";
const PKG_404 = "zz-gone-pkg";
const PKG_503 = "zz-flaky-pkg";
const PKG_NET = "zz-boom-pkg";
const PKG_OK = "zz-fine-pkg";
const PKG_URL = `https://user:${TOKEN}@evil.invalid/x`;
const NAMES = [SLUG, PKG_404, PKG_503, PKG_NET, PKG_OK, PKG_URL, TOKEN, CONN, "user:pw", "evil.invalid", "fetch failed"];

const tool = (identifier: string | null, part = "pypi"): MissingTool => ({ part, identifier });

// Answers by package name; anything else throws an error carrying a credentialed URL and a token.
const probe: RegistryProbe = async (_part, identifier) => {
  if (identifier === PKG_404) return 404;
  if (identifier === PKG_503) return 503;
  if (identifier === PKG_OK) return 200;
  throw new Error(`fetch failed https://user:${TOKEN}@pypi.org/pypi/${identifier}/json token=${TOKEN}`);
};

describe("#95 summarizeMissing", () => {
  it.each([
    ["404 not found", tool(PKG_404), "not_found"],
    ["non-404 status", tool(PKG_503), "http"],
    ["network or timeout", tool(PKG_NET), "network"],
    ["no package mapping", tool(null), "no_mapping"],
    ["a stored identifier that is a URL", tool(PKG_URL), "no_mapping"],
    ["registry answers now", tool(PKG_OK), "reachable"],
    ["a source with no probe", tool("pub.ext", "vscode"), "not_probed"],
  ])("%s", async (_label, missing, kind) => {
    const summary = (await summarizeMissing([missing], probe))[missing.part];
    expect(summary?.total).toBe(1);
    expect(summary?.counts[kind as keyof typeof summary.counts]).toBe(1);
  });

  it("probes at most MISSING_PROBE_LIMIT tools per part, once each; the rest count as not probed", async () => {
    let calls = 0;
    const counting: RegistryProbe = async () => {
      calls++;
      return 200;
    };
    const many = Array.from({ length: MISSING_PROBE_LIMIT + 5 }, () => tool(PKG_OK));
    const summary = (await summarizeMissing(many, counting))["pypi"];
    expect(calls).toBe(MISSING_PROBE_LIMIT);
    expect(summary).toMatchObject({ total: MISSING_PROBE_LIMIT + 5, counts: { reachable: MISSING_PROBE_LIMIT, not_probed: 5 } });
  });

  it("does not probe an identifier that is not a plain package name", async () => {
    let calls = 0;
    await summarizeMissing([tool(PKG_URL)], async () => {
      calls++;
      return 200;
    });
    expect(calls).toBe(0);
  });
});

const ledgerOk = (collector: string, shard: number): LedgerRow => ({
  collector,
  shard,
  shard_count: SHARD_COUNTS[collector as keyof typeof SHARD_COUNTS],
  status: "ok",
  attempted: 10,
  recorded: 4,
  flagged: 0,
  not_found: 6,
  failed: 0,
  skipped_timeout: 0,
});
const allOk = COLLECTOR_PARTS.flatMap((p) => [...Array(SHARD_COUNTS[p]).keys()].map((s) => ledgerOk(p, s)));

// Rows as the database could return them: the slug and name poison every row set.
const poison = { slug: SLUG, tool_slug: SLUG, name: SLUG };
function results(partCoverage: unknown[], missing: unknown[]): unknown[] {
  return [
    [{ collected_date: "2026-12-01", rows: 40 }],
    allOk,
    [{ tools: 50, rows: 40 }],
    [],
    partCoverage,
    missing.map((m) => ({ ...(m as object), ...poison })),
  ];
}

const run = (rows: unknown[], over: { probe?: RegistryProbe; connect?: () => RunReadOnly } = {}) =>
  executeCheck({
    argv: ["--scheduled"],
    now: new Date("2026-12-02T06:00:00Z"),
    connectionString: CONN,
    connect: over.connect ?? ((): RunReadOnly => async () => rows),
    probe: over.probe ?? probe,
  });

const pypiMissing = [
  { part: "pypi", identifier: PKG_404 },
  { part: "pypi", identifier: PKG_404 },
  { part: "pypi", identifier: PKG_503 },
  { part: "pypi", identifier: PKG_NET },
  { part: "pypi", identifier: PKG_OK },
  { part: "pypi", identifier: null },
  { part: "pypi", identifier: PKG_URL },
];
const under = [{ part: "pypi", eligible: 24, recorded: 17 }];

describe("#95 executeCheck counts the missing tools by class", () => {
  it("under the floor: one line of class counts, exit 3", async () => {
    const { exitCode, stdout } = await run(results(under, pypiMissing));
    expect(exitCode).toBe(3);
    expect(stdout).toContain("pypi: 17 of 24 eligible (71%) FAIL under the floor of 90%");
    expect(stdout).toContain(
      "  pypi missing 7: 404 not found=2, HTTP non-404=1, network/timeout=1, no package mapping=2, registry 200 now=1"
    );
    expect(stdout).toMatch(/Result: FAIL \(1 part\(s\) under the coverage floor\)$/m);
  });

  it("a part with no probe prints a count only", async () => {
    const rows = results([{ part: "vscode", eligible: 10, recorded: 2 }], [{ part: "vscode", identifier: "pub.ext" }]);
    expect((await run(rows)).stdout).toContain("  vscode missing 1: not probed=1");
  });

  // #184: the open-weight key is under the same no-names rule; it has no registry probe, so counts only.
  it("the huggingface part prints a not-probed count, never a name, and is never probed", async () => {
    let calls = 0;
    const rows = results(
      [{ part: "huggingface", eligible: 10, recorded: 2 }],
      [{ part: "huggingface", identifier: PKG_404 }]
    );
    const { exitCode, stdout } = await run(rows, {
      probe: async () => {
        calls++;
        return 200;
      },
    });
    expect(exitCode).toBe(3);
    expect(stdout).toContain("  huggingface missing 1: not probed=1");
    expect(calls).toBe(0);
    for (const name of NAMES) expect(stdout).not.toContain(name);
  });

  // Negative: no slug, package name, URL, token or connection string in any output or error path.
  it("never prints a slug, package name, credentialed URL or token", async () => {
    const { stdout, stderr } = await run(results(under, pypiMissing));
    for (const name of NAMES) {
      expect(stdout).not.toContain(name);
      expect(stderr).not.toContain(name);
    }
  });

  it("a probe that throws never changes the exit code or prints its message", async () => {
    const { exitCode, stdout, stderr } = await run(results(under, pypiMissing), {
      probe: async () => {
        throw new Error(`${CONN} ${TOKEN} ${SLUG}`);
      },
    });
    expect(exitCode).toBe(3);
    expect(stdout).toContain("network/timeout=");
    for (const name of NAMES) expect(stdout + stderr).not.toContain(name);
  });

  it("a failing query prints no slug, package name or token", async () => {
    const connect = (): RunReadOnly => async () => {
      throw new Error(`relation missing near ${SLUG} ${PKG_404} ${TOKEN} ${CONN}`);
    };
    const { exitCode, stdout, stderr } = await run([], { connect });
    expect(exitCode).toBe(1);
    for (const name of NAMES) expect(stdout + stderr).not.toContain(name);
  });

  it("a part at or above its floor reports no missing line and the check passes", async () => {
    const { exitCode, stdout } = await run(results([{ part: "pypi", eligible: 24, recorded: 22 }], pypiMissing));
    expect(exitCode).toBe(0);
    expect(stdout).not.toContain("missing 7");
  });
});
