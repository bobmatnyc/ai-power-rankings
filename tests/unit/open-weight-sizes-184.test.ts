/**
 * #184: open-weight seed rows state their size.
 *
 * Why: M3-2 asks for about 25 models with licence and size (D83 dropped price and benchmarks).
 *   The seeds carried licence but no parameter counts, so the size column stayed empty.
 * What: reads every committed seed through `readModelSeeds("all")` and checks each open-weight
 *   row: a positive `parameters_b` with an https source, `active_parameters_b` (when stated) no
 *   larger than the total, and no licence fact on the `kimi` family row. Rows whose Hugging Face card
 *   and config state no size are listed in `UNRESOLVED`; the seed leaves the fact out for them,
 *   never an estimate.
 * Test: `npx vitest run tests/unit/open-weight-sizes-184.test.ts`. No database, no network.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readModelSeeds } from "../../scripts/load-model-seeds";

const ROOT = path.resolve(__dirname, "../..");
const ROWS = readModelSeeds("all", (file) => readFileSync(path.join(ROOT, file), "utf8")).map((e) => e.row);
const OPEN = ROWS.filter((row) => row.openWeight);

// #184: the card and config of these repos state no parameter count (read 2026-12-11).
const UNRESOLVED = new Set(["deepseek-pro", "deepseek-4-0", "deepseek-base", "glm-4", "minimax-base-2"]);

describe("#184 open-weight seed sizes", () => {
  it("covers about 25 open-weight rows", () => {
    expect(OPEN.length).toBeGreaterThanOrEqual(25);
  });

  it("states a positive parameters_b with an https source on every resolved row", () => {
    const missing = OPEN.filter((row) => !UNRESOLVED.has(row.slug))
      .filter((row) => {
        const fact = row.facts.parameters_b;
        return !(typeof fact?.value === "number" && fact.value > 0 && /^https:\/\//.test(fact.sourceUrl));
      })
      .map((row) => row.slug);
    expect(missing).toEqual([]);
  });

  it("lists only real open-weight rows that still lack a size as unresolved", () => {
    const openSlugs = new Set(OPEN.map((row) => row.slug));
    for (const slug of UNRESOLVED) {
      expect(openSlugs.has(slug), slug).toBe(true);
      expect(OPEN.find((row) => row.slug === slug)?.facts.parameters_b, slug).toBeUndefined();
    }
  });

  it("keeps active_parameters_b at or below parameters_b", () => {
    for (const row of OPEN) {
      const active = row.facts.active_parameters_b?.value;
      if (active === undefined) continue;
      const total = row.facts.parameters_b?.value;
      expect(typeof total, row.slug).toBe("number");
      expect(Number(active), row.slug).toBeLessThanOrEqual(Number(total));
    }
  });

  it("states no licence fact on the kimi family row", () => {
    // #184: production holds the licence, and the loader never overwrites.
    const kimi = OPEN.find((row) => row.slug === "kimi");
    expect(kimi).toBeDefined();
    expect(kimi?.facts.licence).toBeUndefined();
  });
});
