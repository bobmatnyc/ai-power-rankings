/**
 * #95: the metrics-history check names the tools a part under its floor is missing.
 *
 * Why: the 2026-12-02 run failed pypi at 17 of 24 (71%) and printed no tool, so nobody
 *   could act without a database read.
 * What: drives `classifyMissing`, `renderMetricsHistoryReport` and `executeCheck` with a fake
 *   database and a fake registry probe (no network, no database). One fixture per failure
 *   class, a floor-met case (nothing named), the exit code and a redaction case.
 * Test: `npx vitest run tests/unit/metrics-missing-tools-95.test.ts`
 */

import { describe, expect, it } from "vitest";
import { COLLECTOR_PARTS, SHARD_COUNTS } from "../../lib/metrics-collectors/registry";
import { type LedgerRow } from "../../lib/metrics-history/check-report";
import {
  classifyMissing,
  MISSING_LIST_LIMIT,
  type MissingTool,
  printable,
  type RegistryProbe,
} from "../../lib/metrics-history/missing-tools";
import { executeCheck, type RunReadOnly } from "../../scripts/check-metrics-history";

const CONN = "postgres://user:pw@db.invalid/x";
const TOKEN = "ghp_SECRET_TOKEN_123";

const tool = (slug: string, identifier: string | null, part = "pypi"): MissingTool => ({ part, slug, identifier });

// A probe answering by package name; "boom" throws an error that carries a credentialed URL and a token.
const probe: RegistryProbe = async (_part, identifier) => {
  if (identifier === "gone-pkg") return 404;
  if (identifier === "flaky-pkg") return 503;
  if (identifier === "limited-pkg") return 429;
  if (identifier === "fine-pkg") return 200;
  throw new Error(`fetch failed https://user:${TOKEN}@pypi.org/pypi/${identifier}/json token=${TOKEN}`);
};

describe("#95 classifyMissing", () => {
  it.each([
    ["404 not found", tool("a", "gone-pkg"), { kind: "not_found" }],
    ["non-404 status", tool("b", "flaky-pkg"), { kind: "http", status: 503 }],
    ["429 status", tool("c", "limited-pkg"), { kind: "http", status: 429 }],
    ["network or timeout", tool("d", "boom-pkg"), { kind: "network" }],
    ["no package mapping", tool("e", null), { kind: "no_mapping" }],
    ["registry answers now", tool("f", "fine-pkg"), { kind: "reachable" }],
    ["a source with no probe", tool("g", "pub.ext", "vscode"), { kind: "not_probed" }],
  ])("%s", async (_label, missing, failure) => {
    expect(await classifyMissing([missing], probe)).toEqual([{ ...missing, failure }]);
  });

  it("lists at most MISSING_LIST_LIMIT tools per part", async () => {
    const many = Array.from({ length: MISSING_LIST_LIMIT + 5 }, (_, i) => tool(`t${i}`, "fine-pkg"));
    expect(await classifyMissing(many, probe)).toHaveLength(MISSING_LIST_LIMIT);
  });

  it("does not probe an identifier that is not a plain package name", async () => {
    let calls = 0;
    const counting: RegistryProbe = async () => {
      calls++;
      return 200;
    };
    const [out] = await classifyMissing([tool("h", `https://user:${TOKEN}@evil.invalid/x`)], counting);
    expect(out?.failure).toEqual({ kind: "no_mapping" });
    expect(calls).toBe(0);
  });

  it("printable hides a URL, credentials and a token-shaped value", () => {
    expect(printable("aider-chat")).toBe("aider-chat");
    expect(printable("@scope/pkg")).toBe("@scope/pkg");
    for (const bad of [`https://u:${TOKEN}@h/x`, "a b", "x:y", "", null]) expect(printable(bad)).toBe("[unprintable]");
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

function results(partCoverage: unknown[], missing: unknown[]): unknown[] {
  return [
    [{ collected_date: "2026-12-01", rows: 40 }],
    allOk,
    [{ tools: 50, rows: 40 }],
    [],
    partCoverage,
    missing,
  ];
}

const run = (rows: unknown[], over: { probe?: RegistryProbe } = {}) => {
  const connect = (): RunReadOnly => async () => rows;
  return executeCheck({
    argv: ["--scheduled"],
    now: new Date("2026-12-02T06:00:00Z"),
    connectionString: CONN,
    connect,
    probe: over.probe ?? probe,
  });
};

const pypiMissing = [
  { part: "pypi", slug: "tool-404", identifier: "gone-pkg" },
  { part: "pypi", slug: "tool-503", identifier: "flaky-pkg" },
  { part: "pypi", slug: "tool-net", identifier: "boom-pkg" },
  { part: "pypi", slug: "tool-nomap", identifier: null },
];

describe("#95 executeCheck names the missing tools", () => {
  it("under the floor: names each tool with its failure class, exits 3, prints no secret", async () => {
    const { exitCode, stdout, stderr } = await run(results([{ part: "pypi", eligible: 24, recorded: 17 }], pypiMissing));
    expect(exitCode).toBe(3);
    expect(stdout).toContain("pypi: 17 of 24 eligible (71%) FAIL under the floor of 90%");
    expect(stdout).toContain("Missing tools, pypi (4 eligible not recorded):");
    expect(stdout).toContain("  - tool-404 (gone-pkg): 404 not found");
    expect(stdout).toContain("  - tool-503 (flaky-pkg): HTTP 503 from the registry");
    expect(stdout).toContain("  - tool-net (boom-pkg): network/timeout");
    expect(stdout).toContain("  - tool-nomap (no identifier): no package mapping");
    expect(stdout).toMatch(/Result: FAIL \(1 part\(s\) under the coverage floor\)$/m);
    for (const secret of [TOKEN, CONN, "user:", "pypi.org/pypi", "fetch failed"]) expect(stdout + stderr).not.toContain(secret);
  });

  it("a credentialed URL as a stored identifier is not echoed", async () => {
    const poisoned = [{ part: "pypi", slug: "tool-x", identifier: `https://user:${TOKEN}@evil.invalid/x` }];
    const { stdout } = await run(results([{ part: "pypi", eligible: 10, recorded: 1 }], poisoned));
    expect(stdout).toContain("  - tool-x ([unprintable]): no package mapping");
    expect(stdout).not.toContain(TOKEN);
  });

  it("a probe that throws never changes the exit code or prints its message", async () => {
    const { exitCode, stdout } = await run(results([{ part: "pypi", eligible: 24, recorded: 17 }], pypiMissing), {
      probe: async () => {
        throw new Error(`${CONN} ${TOKEN}`);
      },
    });
    expect(exitCode).toBe(3);
    expect(stdout).toContain("network/timeout");
    expect(stdout + "").not.toContain(TOKEN);
    expect(stdout).not.toContain(CONN);
  });

  it("a part at or above its floor names nothing and the check passes", async () => {
    const { exitCode, stdout } = await run(results([{ part: "pypi", eligible: 24, recorded: 22 }], pypiMissing));
    expect(exitCode).toBe(0);
    expect(stdout).not.toContain("Missing tools");
    expect(stdout).not.toContain("tool-404");
  });
});
