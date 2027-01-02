/**
 * #610: the package allow-list module and its report-only checks.
 *
 * Why: the allow-list decides which npm package and VS Code extension count; a broken file
 *   must fail loudly, a tool without an entry must read "none", and an offline recompute must
 *   be able to count figures from unlisted packages.
 * What: parses the checked-in file and bad shapes, reads entries, gates a tool's stored data
 *   (both metric paths and the legacy figures) without mutating it, and counts unlisted blocks
 *   in tools and history rows.
 * Test: `npx vitest run tests/unit/package-allowlist-610.test.ts`. No network, no database.
 */

import { describe, expect, it } from "vitest";
import allowListFile from "../../lib/metrics-collectors/package-allowlist.json";
import {
  findUnlistedHistoryBlocks,
  findUnlistedPackageBlocks,
  isListedPackage,
  listedPackage,
  PACKAGE_ALLOWLIST,
  parsePackageAllowList,
  withListedPackagesOnly,
} from "../../lib/metrics-collectors/package-allowlist";

describe("#610 the checked-in allow-list", () => {
  it("names a package or none for npm and vscode for each of the 153 reviewed tools", () => {
    expect(PACKAGE_ALLOWLIST.size).toBe(153);
    expect(Object.keys(allowListFile.tools)).toHaveLength(153);
  });

  it("gives none to every hard-coded id the review rejected", () => {
    expect(listedPackage("aider", "vscode")).toBeNull();
    expect(listedPackage("aider", "npm")).toBeNull();
    expect(listedPackage("qodo-gen", "vscode")).toBeNull();
  });

  it("a tool with no entry is none for both sources", () => {
    expect(listedPackage("not-a-reviewed-tool", "npm")).toBeNull();
    expect(listedPackage("not-a-reviewed-tool", "vscode")).toBeNull();
    expect(isListedPackage("not-a-reviewed-tool", "npm", "anything")).toBe(false);
  });

  it("compares VS Code ids case-insensitively and npm names exactly", () => {
    expect(isListedPackage("amazon-q-developer", "vscode", "amazonwebservices.amazon-q-vscode")).toBe(true);
    expect(isListedPackage("cline", "npm", "cline")).toBe(true);
    expect(isListedPackage("cline", "npm", "Cline")).toBe(false);
  });

  it.each([
    ["no tools object", {}],
    ["an entry that is not an object", { tools: { a: "cline" } }],
    ["a source with no package", { tools: { a: { npm: {}, vscode: { package: "none" } } } }],
    ["a blank package", { tools: { a: { npm: { package: " " }, vscode: { package: "none" } } } }],
  ])("a file with %s is refused", (_name, file) => {
    expect(() => parsePackageAllowList(file)).toThrow(/package allow-list/);
  });
});

describe("#610 withListedPackagesOnly", () => {
  it("drops unlisted blocks from both metric paths and the legacy figures, and does not mutate the tool", () => {
    const tool = {
      slug: "cline",
      data: {
        npm_downloads: 5,
        vscode_installs: 6,
        metrics: { npm: { package_name: "cline-fork", downloads_last_month: 9 }, vscode: { extension_id: "SaoudRizwan.Claude-Dev", installs: 7 } },
        info: { metrics: { npm: { downloads_last_month: 8 } } },
      },
    };
    const before = structuredClone(tool);
    const gated = withListedPackagesOnly(tool);
    expect(gated.data).toEqual({ metrics: { vscode: { extension_id: "SaoudRizwan.Claude-Dev", installs: 7 } }, info: { metrics: {} } });
    expect(tool).toEqual(before);
  });

  it("returns a tool with nothing to drop by reference", () => {
    const tool = { slug: "cline", data: { metrics: { npm: { package_name: "cline", downloads_last_month: 1 }, github: { stars: 2 } } } };
    expect(withListedPackagesOnly(tool)).toBe(tool);
  });
});

describe("#610 report-only checks for an offline recompute", () => {
  it("counts the figures of unlisted blocks in tool data", () => {
    const found = findUnlistedPackageBlocks([
      { slug: "aider", data: { metrics: { npm: { package_name: "aider-chat", downloads_last_month: 1, dependencies_count: 2 } } } },
      { slug: "cline", data: { metrics: { npm: { package_name: "cline", downloads_last_month: 1 } } } },
      { slug: "x", data: null },
    ]);
    expect(found).toEqual([{ slug: "aider", source: "npm", packageId: "aider-chat", figures: 2, where: "data.metrics.npm" }]);
    expect(found.reduce((n, b) => n + b.figures, 0)).toBe(2);
  });

  it("counts unlisted history blocks, a row without a slug included", () => {
    const leaf = (value: unknown) => ({ value });
    const found = findUnlistedHistoryBlocks([
      { toolSlug: "aider", collectedDate: "2027-01-01", metrics: { vscode: { extension_id: leaf("MattFlower.aider"), installs: leaf(3) } } },
      { toolSlug: "cline", collectedDate: "2027-01-01", metrics: { npm: { package_name: leaf("cline"), downloads_last_month: leaf(3) } } },
      { collectedDate: "2027-01-01", metrics: { npm: { package_name: leaf("cline") } } },
    ]);
    expect(found.map((b) => [b.slug, b.source, b.packageId, b.figures])).toEqual([
      ["aider", "vscode", "MattFlower.aider", 1],
      ["(unknown)", "npm", "cline", 0],
    ]);
  });
});
