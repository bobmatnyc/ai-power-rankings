/**
 * VS Code Marketplace gallery collector, moved from scripts/collect-vscode-metrics.ts (#95).
 *
 * Why: the CLI and the collect-metrics cron route share one class, so both collect
 *   the same extension.
 * What: see scripts/collect-vscode-metrics.ts for the CLI that drives it.
 *   #95: a failed gallery query throws, so it is never read as "no extension"; each query
 *   retries a timeout, network error, 429 or 5xx (fetch-retry.ts).
 *   #610: the extension is the one `package-allowlist.json` approves for the tool; a tool with
 *   "none" or no entry gets no value. The known-id map (it held the rejected `MattFlower.aider`
 *   and `Qodo.qodo-gen`), the data fields and the search no longer pick an extension.
 * Test: `tests/unit/metrics-collectors-95.test.ts`, `tests/unit/metrics-failed-not-zero-95.test.ts`,
 *   `tests/unit/package-allowlist-610.test.ts`
 */

import { fetchWithRetry } from "./fetch-retry";
import type { CollectorOptions } from "./fetch-signal";
import { listedPackage, type PackageAllowList, PACKAGE_ALLOWLIST } from "./package-allowlist";

export interface VSCodeMetrics {
  extension_id: string;
  publisher: string;
  extension_name: string;
  installs: number;
  rating: number;
  ratings_count: number;
  last_updated: string;
  version: string;
  display_name: string;
  description: string;
  collected_at: string;
}

export interface ExtensionSearchResult {
  extensionId: string;
  publisher: string;
  extensionName: string;
  displayName: string;
  shortDescription: string;
  statistics: Array<{ statisticName: string; value: number }>;
  versions: Array<{
    version: string;
    lastUpdated: string;
    properties?: Array<{ key: string; value: string }>;
  }>;
}

export class VSCodeMarketplaceCollector {
  private baseUrl = "https://marketplace.visualstudio.com/_apis/public/gallery";
  private requestDelay = 2000; // 2 seconds between requests

  // #95: the caller's signal (the cron run deadline) joins every fetch's timeout.
  private signal: AbortSignal | undefined;

  // #610: the approved extension per tool; tests pass their own.
  private allowList: PackageAllowList;

  constructor(options: CollectorOptions & { allowList?: PackageAllowList } = {}) {
    this.signal = options.signal;
    this.allowList = options.allowList ?? PACKAGE_ALLOWLIST;
  }

  /** #95: one gallery query. Throws on a failed request or a body without an extension list. */
  private async queryExtensions(payload: unknown): Promise<any[]> {
    const response = await fetchWithRetry(`${this.baseUrl}/extensionquery`, this.signal, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json;api-version=3.0-preview.1",
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`VS Code API error: ${response.status} ${response.statusText}`);
    const extensions = (await response.json())?.results?.[0]?.extensions;
    if (!Array.isArray(extensions)) throw new Error("VS Code API body has no extension list");
    return extensions;
  }

  /**
   * Search for an extension by name. Throws when the query fails (#95).
   */
  async searchExtension(query: string): Promise<ExtensionSearchResult[]> {
    const payload = {
      filters: [
        {
          criteria: [
            { filterType: 10, value: query }, // Search text
            { filterType: 8, value: "Microsoft.VisualStudio.Code" }, // Target platform
          ],
          pageNumber: 1,
          pageSize: 10,
          sortBy: 4, // Sort by downloads
          sortOrder: 0, // Descending
        },
      ],
      assetTypes: [],
      flags: 914, // Flags for returned data
    };

    const extensions = await this.queryExtensions(payload);
    return extensions.map((ext: any) => ({
      extensionId: `${ext.publisher.publisherName}.${ext.extensionName}`,
      publisher: ext.publisher.publisherName,
      extensionName: ext.extensionName,
      displayName: ext.displayName,
      shortDescription: ext.shortDescription || "",
      statistics: ext.statistics || [],
      versions: ext.versions || [],
    }));
  }

  /**
   * Get extension by exact ID; null when the gallery has none. Throws when the query fails (#95).
   */
  async getExtensionById(extensionId: string): Promise<VSCodeMetrics | null> {
    const [publisher, extensionName] = extensionId.split(".");
    if (!publisher || !extensionName) {
      console.error(`   ⚠️  Invalid extension ID format: ${extensionId}`);
      return null;
    }

    const payload = {
      filters: [
        {
          criteria: [
            { filterType: 7, value: `${publisher}.${extensionName}` }, // Extension ID
            { filterType: 8, value: "Microsoft.VisualStudio.Code" },
          ],
          pageNumber: 1,
          pageSize: 1,
        },
      ],
      assetTypes: [],
      flags: 914,
    };

    const extensions = await this.queryExtensions(payload);
    return extensions.length === 0 ? null : this.parseExtensionData(extensions[0]);
  }

  /**
   * Parse raw extension data into metrics
   */
  private parseExtensionData(extensionData: any): VSCodeMetrics {
    const statistics = extensionData.statistics || [];
    const versions = extensionData.versions || [];

    const getStatValue = (name: string): number => {
      const stat = statistics.find((s: any) => s.statisticName === name);
      return stat ? stat.value : 0;
    };

    // #95: no install statistic is an incomplete body, not 0 installs. An unrated extension
    // carries no rating statistic, so an absent rating stays 0.
    const installs = statistics.find((s: any) => s.statisticName === "install")?.value;
    if (typeof installs !== "number") throw new Error("VS Code API body has no install statistic");
    const avgRating = getStatValue("averagerating");
    const ratingCount = getStatValue("ratingcount");

    const latestVersion = versions[0] || {};

    return {
      extension_id: `${extensionData.publisher.publisherName}.${extensionData.extensionName}`,
      publisher: extensionData.publisher.publisherName,
      extension_name: extensionData.extensionName,
      installs: installs,
      rating: avgRating,
      ratings_count: ratingCount,
      last_updated: latestVersion.lastUpdated || new Date().toISOString(),
      version: latestVersion.version || "unknown",
      display_name: extensionData.displayName || "",
      description: extensionData.shortDescription || "",
      collected_at: new Date().toISOString(),
    };
  }

  /** #610: the approved extension id for `toolSlug`, or null ("none", or no entry). */
  listedExtension(toolSlug: string): string | null {
    return listedPackage(toolSlug, "vscode", this.allowList);
  }

  /**
   * The metrics of the tool's approved extension (#610); null when the allow-list names none
   * (no request is made) or the gallery has no such extension. No search and no name pattern.
   * #95: throws when a gallery query fails.
   */
  async findExtensionForTool(_toolName: string, toolSlug: string): Promise<VSCodeMetrics | null> {
    const listed = this.listedExtension(toolSlug);
    if (listed === null) {
      console.log(`   ℹ️  No approved VS Code extension for ${toolSlug}`);
      return null;
    }
    console.log(`   Using approved extension ID: ${listed}`);
    const metrics = await this.getExtensionById(listed);
    // #610: the gallery matches ids case-insensitively; any other extension is not the approved one.
    if (metrics && metrics.extension_id.toLowerCase() !== listed.toLowerCase()) {
      throw new Error(`VS Code gallery returned ${metrics.extension_id} for approved extension ${listed}`);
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

