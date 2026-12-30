/**
 * Request shape of the vendor-only supplementary Tavily pass.
 *
 * Why: #516 — the vendor pass sent `topic: "news"` with ~35 vendor domains and
 * returned about 1 result per run (12-02 06:00Z: `vendor=1`). Tavily's API
 * reference defines `news` as "real-time updates ... covered by mainstream
 * media sources"; vendor blogs and changelogs are not mainstream media, so the
 * topic filter and the vendor domain list intersect to almost nothing.
 * `general` is the documented topic for "a wide range of sources". `days` is
 * not in the current search reference at all; `start_date` is, and works for
 * every topic. The same reference says `filter_by_published_date` removes
 * results outside the window and results with no detectable date. That second
 * part matters here: `isFreshPublishedDate` (automated-ingestion.service.ts)
 * treats an undated candidate as fresh, so without the filter an old vendor page
 * would enter the pipeline as current news. Tavily's search best-practices page
 * says "Keep domain lists short and relevant for best results", so the vendor
 * list is split into groups and one group is searched per UTC day.
 * What: pure builders for the vendor pass — the domain group for a day, the
 * `start_date` for a lookback, and the full request. One Tavily call, basic
 * depth and `max_results: 10` stay as before; the caller sets those.
 * Test: `tests/unit/vendor-discovery-pass-516.test.ts`,
 * `tests/unit/vendor-pass-476.test.ts`.
 */

import { TOOL_VENDOR_DOMAINS } from "./discovery-domains";
import { VENDOR_RELEASE_QUERY } from "./discovery-queries";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * #516: vendor domain groups rotated by UTC day. A post stays inside the
 * lookback for `days` days, so with `days >= VENDOR_DOMAIN_GROUPS` every
 * vendor's domain is searched at least once while each post is still in range.
 */
export const VENDOR_DOMAIN_GROUPS = 2;

/** Request fields of the vendor pass that differ from the other passes. */
export interface VendorPassRequest {
  query: string;
  includeDomains: string[];
  topic: "general";
  /** `YYYY-MM-DD`; absent when the caller gave no lookback. */
  startDate?: string;
  /** True exactly when `startDate` is set. */
  filterByPublishedDate: boolean;
}

/**
 * Returns the domains to search on `now`'s UTC day: every `groups`-th domain,
 * starting at the day's offset, so each group mixes large and small vendors.
 * With `groups <= 1` it returns every domain. The groups for days 0..groups-1
 * partition `domains`: each domain is in exactly one group.
 */
export function vendorDomainGroup(
  domains: readonly string[],
  now: Date,
  groups: number = VENDOR_DOMAIN_GROUPS
): string[] {
  if (!Number.isInteger(groups) || groups <= 1) return [...domains];
  const offset = groupOffset(now, groups);
  return domains.filter((_, i) => i % groups === offset);
}

/** #516: index of `now`'s UTC day in a rotation of `groups` groups. */
function groupOffset(now: Date, groups: number): number {
  return Math.floor(now.getTime() / MS_PER_DAY) % groups;
}

/** #516: how many domain groups the vendor pass rotates through for a lookback. */
function vendorGroupCount(days?: number): number {
  const hasWindow = typeof days === "number" && Number.isFinite(days) && days > 0;
  return hasWindow && days >= VENDOR_DOMAIN_GROUPS ? VENDOR_DOMAIN_GROUPS : 1;
}

/**
 * #516: id of the domain group buildVendorPassRequest searches for `now` and
 * `days`, as `<index>/<group count>`; `0/1` when it searches every vendor domain.
 * Test: `tests/unit/discovery-pass-funnel-516.test.ts`.
 */
export function vendorDomainGroupId(now: Date, days?: number): string {
  const groups = vendorGroupCount(days);
  return `${groups <= 1 ? 0 : groupOffset(now, groups)}/${groups}`;
}

/** UTC calendar date `days` days before `now`, as `YYYY-MM-DD`. */
export function vendorPassStartDate(now: Date, days: number): string {
  return new Date(now.getTime() - days * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Builds the vendor pass request for `now` and an optional lookback in days.
 * Domains rotate only when the lookback covers every group (see
 * VENDOR_DOMAIN_GROUPS); with no lookback, or a shorter one, it searches every
 * vendor domain so no vendor drops out of the window.
 */
export function buildVendorPassRequest(now: Date, days?: number): VendorPassRequest {
  const hasWindow = typeof days === "number" && Number.isFinite(days) && days > 0;
  const groups = vendorGroupCount(days); // #516: shared with vendorDomainGroupId
  return {
    query: VENDOR_RELEASE_QUERY,
    includeDomains: vendorDomainGroup(TOOL_VENDOR_DOMAINS, now, groups),
    topic: "general",
    ...(hasWindow ? { startDate: vendorPassStartDate(now, days) } : {}),
    filterByPublishedDate: hasWindow,
  };
}
