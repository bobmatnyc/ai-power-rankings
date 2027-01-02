/**
 * npm registry and downloads API collector, moved from scripts/collect-npm-metrics.ts (#95).
 *
 * Why: the CLI and the collect-metrics cron route share one class, so both collect
 *   the same package.
 * What: see scripts/collect-npm-metrics.ts for the CLI that drives it.
 *   #95: a failed registry lookup or search throws, so it is never read as "no package".
 *   A failed downloads request leaves that figure out of the metrics, never 0; the other
 *   values are kept. Requests retry a timeout, network error, 429 or 5xx (fetch-retry.ts);
 *   the last-week request does not.
 *   Downloads are fetched only for the package that is returned.
 *   #610: the package is the one `package-allowlist.json` approves for the tool; a tool with
 *   "none" or no entry gets no value. The known-package map, the data fields, the guessed
 *   names and the search no longer pick a package.
 * Test: `tests/unit/metrics-collectors-95.test.ts`, `tests/unit/metrics-failed-not-zero-95.test.ts`,
 *   `tests/unit/package-allowlist-610.test.ts`
 */

import { fetchWithRetry } from "./fetch-retry";
import { type CollectorOptions, fetchSignal } from "./fetch-signal";
import { listedPackage, type PackageAllowList, PACKAGE_ALLOWLIST } from "./package-allowlist";

/** #95: the names npm can hold; for any other name a 400, 405 or 422 also means "no such package". */
const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

export interface NpmMetrics {
  package_name: string;
  // #95: absent when the downloads request failed; never a stand-in 0.
  downloads_last_month?: number;
  downloads_last_week?: number;
  current_version: string;
  license: string;
  dependencies_count: number;
  author: string;
  description: string;
  homepage: string;
  repository: string;
  last_publish: string;
  collected_at: string;
}

export interface NpmPackageInfo {
  name: string;
  version: string;
  description?: string;
  license?: string;
  author?: { name?: string; email?: string } | string;
  homepage?: string;
  repository?: { type?: string; url?: string } | string;
  dist?: {
    tarball?: string;
    shasum?: string;
  };
  dependencies?: Record<string, string>;
  lastPublish: string;
}

export class NpmMetricsCollector {
  private registryUrl = "https://registry.npmjs.org";
  private downloadsUrl = "https://api.npmjs.org/downloads";
  private requestDelay = 1000; // 1 second between requests

  // #95: the caller's signal (the cron run deadline) joins every fetch's timeout.
  private signal: AbortSignal | undefined;

  // #610: the approved package per tool; tests pass their own.
  private allowList: PackageAllowList;

  constructor(options: CollectorOptions & { allowList?: PackageAllowList } = {}) {
    this.signal = options.signal;
    this.allowList = options.allowList ?? PACKAGE_ALLOWLIST;
  }

  /**
   * Get package information from npm registry.
   * #95: null only when npm has no such package (404, or unpublished). A failed request or an
   * incomplete document throws.
   */
  async getPackageInfo(packageName: string): Promise<NpmPackageInfo | null> {
    const response = await fetchWithRetry(`${this.registryUrl}/${encodeURIComponent(packageName)}`, this.signal);
    if (response.status === 404) return null;
    // #95: a guessed name npm cannot hold has no package; its refusal must not fail the tool.
    if ([400, 405, 422].includes(response.status) && !NPM_NAME.test(packageName)) return null;
    if (!response.ok) throw new Error(`npm registry error: ${response.status} ${response.statusText}`);

    const data = await response.json();

    // Get latest version info
    const latestVersion = data["dist-tags"]?.latest || Object.keys(data.versions || {}).pop();
    const versionInfo = data.versions?.[latestVersion];

    if (!versionInfo) {
      if (data.time?.unpublished) return null;
      // #95: a 200 without its latest version is an incomplete body, not "no package".
      throw new Error("npm registry document has no latest version");
    }

    return {
      name: data.name,
      version: latestVersion,
      description: versionInfo.description || data.description || "",
      license: versionInfo.license || "",
      author: versionInfo.author || data.author,
      homepage: versionInfo.homepage || data.homepage || "",
      repository: versionInfo.repository || data.repository,
      dist: versionInfo.dist,
      dependencies: versionInfo.dependencies || {},
      // #95: from this document; a second fetch could fail and store "".
      lastPublish: data.time?.[latestVersion] || "",
    };
  }

  /**
   * #95: downloads in the period, or undefined when the API gave no count. A 404 is no count
   * too: the registry has the package, so "not found" there is a missing figure, not 0.
   */
  private async getDownloads(period: "last-month" | "last-week", packageName: string): Promise<number | undefined> {
    try {
      const url = `${this.downloadsUrl}/point/${period}/${encodeURIComponent(packageName)}`;
      // #95: one attempt for last-week: scoring never reads it, and its retry waits cost other tools their slot.
      const response =
        period === "last-week" ? await fetch(url, { signal: fetchSignal(this.signal) }) : await fetchWithRetry(url, this.signal);
      if (!response.ok) throw new Error(`npm downloads API error: ${response.status}`);
      const downloads = (await response.json())?.downloads;
      if (typeof downloads !== "number" || !Number.isFinite(downloads)) throw new Error("npm downloads API body has no count");
      return downloads;
    } catch (error) {
      console.error(`   ⚠️  Failed to fetch ${period} downloads: ${error}`);
      return undefined;
    }
  }

  /** Last-month downloads; undefined when the request failed (#95). */
  async getDownloadStats(packageName: string): Promise<number | undefined> {
    return this.getDownloads("last-month", packageName);
  }

  /** Last-week downloads, from one attempt; undefined when the request failed (#95). */
  async getWeeklyDownloads(packageName: string): Promise<number | undefined> {
    return this.getDownloads("last-week", packageName);
  }

  /**
   * Collect all metrics for an npm package; null when npm has no such package.
   * Throws when the registry lookup fails (#95).
   */
  async collectMetrics(packageName: string): Promise<NpmMetrics | null> {
    console.log(`   Fetching package info...`);
    const packageInfo = await this.getPackageInfo(packageName);

    if (!packageInfo) {
      return null;
    }

    // Parse author
    let authorName = "";
    if (typeof packageInfo.author === "string") {
      authorName = packageInfo.author;
    } else if (packageInfo.author?.name) {
      authorName = packageInfo.author.name;
    }

    // Parse repository URL
    let repoUrl = "";
    if (typeof packageInfo.repository === "string") {
      repoUrl = packageInfo.repository;
    } else if (packageInfo.repository?.url) {
      repoUrl = packageInfo.repository.url;
    }

    const metrics: NpmMetrics = {
      package_name: packageInfo.name,
      current_version: packageInfo.version,
      license: packageInfo.license || "unknown",
      dependencies_count: Object.keys(packageInfo.dependencies || {}).length,
      author: authorName,
      description: packageInfo.description || "",
      homepage: packageInfo.homepage || "",
      repository: repoUrl,
      last_publish: packageInfo.lastPublish,
      collected_at: new Date().toISOString(),
    };

    console.log(`   Fetching download stats...`);
    // #95: a figure that was not read is left out, never stored as 0.
    const month = await this.getDownloadStats(packageName);
    if (month !== undefined) metrics.downloads_last_month = month;
    const week = await this.getWeeklyDownloads(packageName);
    if (week !== undefined) metrics.downloads_last_week = week;
    return metrics;
  }

  /**
   * Search npm registry for packages. #95: throws on a failed search; [] only when npm answers none.
   */
  async searchPackages(query: string): Promise<string[]> {
    const response = await fetchWithRetry(
      `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=10`,
      this.signal
    );
    if (!response.ok) throw new Error(`npm search error: ${response.status} ${response.statusText}`);
    const data = await response.json();
    if (!Array.isArray(data?.objects)) throw new Error("npm search body has no result list");
    return data.objects.map((obj: any) => obj.package.name);
  }

  /** #610: the approved package for `toolSlug`, or null ("none", or no entry). */
  listedPackage(toolSlug: string): string | null {
    return listedPackage(toolSlug, "npm", this.allowList);
  }

  /**
   * The metrics of the tool's approved package (#610); null when the allow-list names none
   * (no request is made) or npm has no such package. No search and no guessed name.
   * #95: throws when a registry request fails.
   */
  async findPackageForTool(_toolName: string, toolSlug: string): Promise<NpmMetrics | null> {
    const listed = this.listedPackage(toolSlug);
    if (listed === null) {
      console.log(`   ℹ️  No approved npm package for ${toolSlug}`);
      return null;
    }
    console.log(`   Using approved package: ${listed}`);
    const metrics = await this.collectMetrics(listed);
    // #610: a registry document for another name (a redirect or rename) is not the approved package.
    if (metrics && metrics.package_name !== listed) {
      throw new Error(`npm registry returned ${metrics.package_name} for approved package ${listed}`);
    }
    return metrics;
  }

  /**
   * Rate limiting delay
   */
  async delay(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.requestDelay));
  }
}

