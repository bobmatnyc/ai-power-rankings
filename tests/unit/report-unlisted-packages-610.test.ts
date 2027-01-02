/**
 * #610: the offline report of figures from unlisted packages.
 *
 * Why: criterion 4's recompute must count figures from unlisted packages in a production copy.
 * What: feeds `reportUnlistedPackages` a copy shaped like the 2026-12-31 backup (`data` as a JSON
 *   string) plus history rows, and checks the count line and the offending rows.
 * Test: `npx vitest run tests/unit/report-unlisted-packages-610.test.ts`. No file, no database.
 */

import { describe, expect, it } from "vitest";
import { reportUnlistedPackages } from "../../scripts/report-unlisted-packages";

describe("#610 report-unlisted-packages", () => {
  it("counts figures from unlisted blocks in tool data and history, and lists each block", () => {
    const copy = {
      tools: [
        { slug: "aider", data: JSON.stringify({ metrics: { vscode: { extension_id: "MattFlower.aider", installs: 5, rating: 4 } } }) },
        { slug: "cline", data: { metrics: { npm: { package_name: "cline", downloads_last_month: 9 } } } },
      ],
      history: [
        { tool_slug: "cline", collected_date: "2027-01-01", metrics: { npm: { package_name: { value: "cline-fork" }, downloads_last_month: { value: 3 } } } },
      ],
    };
    const { figures, text } = reportUnlistedPackages(copy);
    expect(figures).toBe(3);
    expect(text.split("\n")[0]).toBe("figures from unlisted packages: 3");
    expect(text).toContain("aider\tvscode\tMattFlower.aider\tfigures=2\tdata.metrics.vscode");
    expect(text).toContain("cline\tnpm\tcline-fork\tfigures=1\thistory 2027-01-01.npm");
    expect(text).not.toContain("cline\tnpm\tcline\t");
  });

  it("a copy with only approved packages reports 0", () => {
    const copy = { tools: [{ slug: "cline", data: { metrics: { npm: { package_name: "cline", downloads_last_month: 9 } } } }] };
    expect(reportUnlistedPackages(copy).text.split("\n")[0]).toBe("figures from unlisted packages: 0");
  });

  it("a file without a tools array is refused", () => {
    expect(() => reportUnlistedPackages({ rows: [] })).toThrow(/no tools array/);
  });
});
