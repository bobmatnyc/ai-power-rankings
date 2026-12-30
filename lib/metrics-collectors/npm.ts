/**
 * npm registry and downloads API collector, moved from scripts/collect-npm-metrics.ts (#95).
 *
 * Why: the CLI and the collect-metrics cron route share one class, so both use
 *   the same matching heuristics.
 * What: see scripts/collect-npm-metrics.ts for the CLI that drives it.
 *   #95: a failed registry lookup or search throws, so it is never read as "no package".
 *   A failed downloads request leaves that figure out of the metrics, never 0; the other
 *   values are kept. Requests retry a timeout, network error, 429 or 5xx (fetch-retry.ts);
 *   the last-week request does not.
 *   Downloads are fetched only for the package that is returned.
 * Test: `tests/unit/metrics-collectors-95.test.ts`, `tests/unit/metrics-failed-not-zero-95.test.ts`
 */

import { fetchWithRetry } from "./fetch-retry";
import { type CollectorOptions, fetchSignal } from "./fetch-signal";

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

  constructor(options: CollectorOptions = {}) {
    this.signal = options.signal;
  }

  // Manual mapping for well-known packages
  private knownPackages: Record<string, string | null> = {
    "continue-dev": "@continuedev/continue",
    continue: "@continuedev/continue",
    aider: "aider-chat",
    "openai-cli": "openai",
    "anthropic-cli": "@anthropic-ai/sdk",
    "github-copilot-cli": "@githubnext/github-copilot-cli",
    cursor: null, // No npm package
    windsurf: null, // No npm package
  };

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
   * #95: with `match`, a package that fails `validatePackageMatch` is null too, before its
   * downloads are requested. Throws when the registry lookup fails.
   */
  async collectMetrics(
    packageName: string,
    match?: { toolName: string; toolSlug: string }
  ): Promise<NpmMetrics | null> {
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
    if (match && !this.validatePackageMatch(match.toolName, match.toolSlug, metrics)) return null;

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

  /**
   * Try to find npm package for a tool. #95: throws when a registry request fails.
   */
  async findPackageForTool(
    toolName: string,
    toolSlug: string,
    toolData: any
  ): Promise<NpmMetrics | null> {
    // Strategy 0: Check manual mapping first
    const knownPackage =
      this.knownPackages[toolSlug.toLowerCase()] ||
      this.knownPackages[toolName.toLowerCase()];

    if (knownPackage === null) {
      console.log(`   ℹ️  Tool is known to not have an npm package`);
      return null;
    }

    if (knownPackage) {
      console.log(`   Using known package: ${knownPackage}`);
      return await this.collectMetrics(knownPackage);
    }

    // Strategy 1: Check if package name is in tool data
    const possibleFields = ["npm_package", "package_name", "npm", "package"];

    for (const field of possibleFields) {
      const packageName = toolData[field] || (toolData.info && toolData.info[field]) || null;
      if (packageName && typeof packageName === "string") {
        console.log(`   Found package in data: ${packageName}`);
        const metrics = await this.collectMetrics(packageName);
        if (metrics) return metrics;
      }
    }

    // Strategy 2: Try common patterns
    const patterns = [
      toolSlug.toLowerCase(),
      `@${toolSlug.toLowerCase()}/${toolSlug.toLowerCase()}`,
      toolName.toLowerCase().replace(/\s+/g, "-"),
      toolName.toLowerCase().replace(/\s+/g, ""),
    ];

    for (const pattern of patterns) {
      console.log(`   Trying package: ${pattern}`);
      // Validated as related to the tool before its downloads are fetched (#95).
      const metrics = await this.collectMetrics(pattern, { toolName, toolSlug });
      if (metrics) return metrics;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    // Strategy 3: Search npm
    console.log(`   Searching npm registry: ${toolName}`);
    const searchResults = await this.searchPackages(toolName);

    if (searchResults.length > 0) {
      // Try first few results
      for (const packageName of searchResults.slice(0, 3)) {
        const metrics = await this.collectMetrics(packageName, { toolName, toolSlug });
        if (metrics) {
          console.log(`   Found via search: ${packageName}`);
          return metrics;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }

    return null;
  }

  /**
   * Validate that package is likely related to the tool
   */
  private validatePackageMatch(
    toolName: string,
    toolSlug: string,
    metrics: NpmMetrics
  ): boolean {
    const toolNameLower = toolName.toLowerCase();
    const toolSlugLower = toolSlug.toLowerCase();
    const packageNameLower = metrics.package_name.toLowerCase();
    const descLower = metrics.description.toLowerCase();

    // Check if tool name/slug appears in package name or description
    const toolWords = toolNameLower.split(/\s+/).filter((w) => w.length > 2);

    const hasNameMatch =
      packageNameLower.includes(toolSlugLower) ||
      packageNameLower.includes(toolNameLower) ||
      toolWords.some((word) => packageNameLower.includes(word));

    const hasDescMatch =
      descLower.includes(toolNameLower) ||
      toolWords.some((word) => descLower.includes(word));

    // Check if it's AI/coding related
    const aiCodingKeywords = [
      "ai",
      "code",
      "coding",
      "assistant",
      "copilot",
      "completion",
      "intelligence",
      "autocomplete",
      "suggest",
      "chat",
      "agent",
      "cli",
      "sdk",
    ];

    const hasAICodingKeyword = aiCodingKeywords.some(
      (keyword) => packageNameLower.includes(keyword) || descLower.includes(keyword)
    );

    return (hasNameMatch || hasDescMatch) && hasAICodingKeyword;
  }

  /**
   * Rate limiting delay
   */
  async delay(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.requestDelay));
  }
}

