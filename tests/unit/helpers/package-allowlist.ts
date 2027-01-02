/**
 * #610: an allow-list and package ids for fixture tools, which are not real tools.
 *
 * Why: scoring and the history fold count an npm or VS Code figure only for the package the
 *   allow-list approves. Fixtures of other behaviour (freshness, the fold, the compare) name
 *   their own approved packages so that behaviour is still what they measure.
 * What: `fixtureAllowList` approves `fixture-<slug>` (npm) and `fixture.<slug>` (VS Code) for each
 *   slug; `withFixturePackages` gives history rows a `toolSlug` and those package id leaves.
 */

import {
  PACKAGE_ID_KEYS,
  PACKAGE_SOURCES,
  type PackageAllowList,
  type PackageSource,
  parsePackageAllowList,
} from "../../../lib/metrics-collectors/package-allowlist";
import type { MetricsHistoryRow } from "../../../lib/metrics-history/point-in-time";

export const fixturePackage = (source: PackageSource, slug: string): string =>
  source === "npm" ? `fixture-${slug}` : `fixture.${slug}`;

export function fixtureAllowList(slugs: readonly string[]): PackageAllowList {
  return parsePackageAllowList({
    tools: Object.fromEntries(
      slugs.map((slug) => [slug, { npm: { package: fixturePackage("npm", slug) }, vscode: { package: fixturePackage("vscode", slug) } }])
    ),
  });
}

/** Adds the fixture package id leaf to every npm or vscode block of `metrics` that has none. */
export function withFixtureIds<T extends Record<string, unknown>>(slug: string, metrics: T): T {
  const out: Record<string, unknown> = { ...metrics };
  for (const source of PACKAGE_SOURCES) {
    const block = out[source];
    if (!block || typeof block !== "object") continue;
    const key = PACKAGE_ID_KEYS[source];
    if (key in block) continue;
    out[source] = { [key]: { value: fixturePackage(source, slug), source: "test", as_of: "2026-01-01" }, ...block };
  }
  return out as T;
}

/** History rows with `toolSlug` (from `slugOf`, default the tool id) and fixture package ids. */
export function withFixturePackages(rows: readonly MetricsHistoryRow[], slugOf: (toolId: string) => string = (id) => id): MetricsHistoryRow[] {
  return rows.map((row) => {
    const slug = row.toolSlug ?? slugOf(row.toolId);
    return { ...row, toolSlug: slug, metrics: withFixtureIds(slug, row.metrics) };
  });
}
