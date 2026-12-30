/**
 * GitHub REST collector, moved unchanged from scripts/collect-github-metrics.ts (#95).
 *
 * Why: the CLI and the collect-metrics cron route share one class, so both use
 *   the same matching heuristics. The only changes are a per-fetch timeout and
 *   a request-budget guard (no rate-limit sleep) and 403/429 failures (tokenless mode, #95).
 *   #95: a 404 on the repo call throws GitHubRepoNotFoundError, which the cron adapter
 *   records as not_found. The cron adapter in registry.ts reads the token env var.
 * What: see scripts/collect-github-metrics.ts for the CLI that drives it.
 *   #95: URL discovery also reads the fields the app stores a repo in (`GITHUB_URL_PATHS`).
 *   #95: a failed token check records its HTTP status and rate-limit headers (`verifyFailure`).
 * Test: `tests/unit/metrics-collectors-95.test.ts`, `tests/unit/metrics-github-tokenless-95.test.ts`,
 *   `tests/unit/metrics-collection-health-95.test.ts`, `tests/unit/metrics-github-token-shards-95.test.ts`,
 *   `tests/unit/metrics-transient-retry-95.test.ts`, `tests/unit/metrics-failed-not-zero-95.test.ts`
 */

import { fetchWithRetry } from "./fetch-retry";
import type { CollectorOptions } from "./fetch-signal";

export interface GitHubMetrics {
  stars: number;
  forks: number;
  watchers: number;
  open_issues: number;
  subscribers_count: number;
  created_at: string;
  updated_at: string;
  pushed_at: string;
  language: string | null;
  has_issues: boolean;
  has_wiki: boolean;
  // #95: absent in unauthenticated mode; never a stand-in 0.
  commit_count_30d?: number;
  contributors_count?: number;
  last_updated: string;
}

export interface GitHubRepoInfo {
  owner: string;
  repo: string;
  url: string;
}

/** #95: a 403 or 429 from GitHub. Never a metric value; the caller records the tool as failed. */
export class GitHubRateLimitError extends Error {
  constructor(
    readonly status: number,
    detail: string
  ) {
    super(`GitHub API rate limited or forbidden: ${status} ${detail}`);
    this.name = "GitHubRateLimitError";
  }
}

/**
 * #95: a 404 on `GET /repos/{owner}/{repo}`: the stored repo URL names no repo. The adapter
 * records the tool `not_found`, as pypi does a 404. A 404 on any later call stays a failure.
 */
export class GitHubRepoNotFoundError extends Error {
  constructor(owner: string, repo: string) {
    super(`GitHub repo not found: ${owner}/${repo}`);
    this.name = "GitHubRepoNotFoundError";
  }
}

/** #95: rate-limit state read from response headers. `null` until a response reports it. */
export interface GitHubRateLimit {
  remaining: number | null;
  reset: number | null;
  limit: number | null;
}

/** #95: requests one tool costs: repo only without a token, repo + commits + contributors with one. */
export const REQUESTS_PER_TOOL_UNAUTH = 1;
export const REQUESTS_PER_TOOL_AUTH = 3;

/** #95: response headers a failed token check logs; the request id only when GitHub sent one. */
const VERIFY_FAILURE_HEADERS = [
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-resource",
  "x-github-request-id",
] as const;

function headerInt(response: Response, name: string): number | null {
  const raw = response.headers.get(name);
  if (raw === null || raw.trim() === "") return null;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : null;
}

/** #95: 5xx only. A 429 closes the request budget (`githubRequest`), so it is not retried here. */
const isServerError = (status: number): boolean => status >= 500;

/** #95: a count from a GitHub body; a missing one is an incomplete body, not 0. */
function requiredCount(body: any, key: string): number {
  const value = body?.[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`GitHub API body has no ${key}`);
  return value;
}

/** #95: a list length from a GitHub body; a body that is not a list is a failure, not 0. */
function listLength(body: unknown): number {
  if (!Array.isArray(body)) throw new Error("GitHub API body is not a list");
  return body.length;
}

export class GitHubMetricsCollector {
  private token: string;
  private baseUrl = "https://api.github.com";
  // #95: seeded from real response headers, not an assumed 5000.
  private rateLimit: GitHubRateLimit = { remaining: null, reset: null, limit: null };

  // #95: the caller's signal (the cron run deadline) joins every fetch's timeout.
  private signal: AbortSignal | undefined;

  /**
   * #95: why the last `verifyToken()` failed: the HTTP status and rate-limit headers, or the
   * thrown error's class and message. Null after a pass. Never holds the token.
   */
  verifyFailure: string | null = null;

  constructor(token: string | undefined, options: CollectorOptions = {}) {
    // #95: an absent or blank token means unauthenticated mode (owner ruling A9e; D99 allows a token).
    this.token = (token ?? "").trim();
    this.signal = options.signal;
  }

  /** #95: true when a token is present; false means repo metadata only. */
  get authenticated(): boolean {
    return this.token !== "";
  }

  /** #95: a copy of the header-seeded rate-limit state. */
  getRateLimit(): GitHubRateLimit {
    return { ...this.rateLimit };
  }

  /** #95: never sends `Authorization` without a token (no `Bearer ""`). */
  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/vnd.github.v3+json" };
    if (this.authenticated) headers["Authorization"] = `Bearer ${this.token}`;
    return headers;
  }

  /** #95: requests one tool needs in the current mode. */
  requestsPerTool(): number {
    return this.authenticated ? REQUESTS_PER_TOOL_AUTH : REQUESTS_PER_TOOL_UNAUTH;
  }

  /**
   * #95: why the next tool must not be fetched, or null when it may run.
   * Unknown budget (no response yet) allows the first tool; its headers seed the state.
   */
  budgetStopReason(nowMs: number = Date.now()): string | null {
    const { remaining, reset } = this.rateLimit;
    const need = this.requestsPerTool();
    if (remaining === null || remaining >= need) return null;
    if (reset !== null && reset * 1000 <= nowMs) return null; // window has rolled over
    const resetAt = reset === null ? "unknown" : new Date(reset * 1000).toISOString();
    return `github rate-limit budget exhausted: ${remaining} remaining, ${need} needed per tool, resets ${resetAt}`;
  }

  /**
   * Extract owner/repo from various GitHub URL formats
   */
  private parseGitHubUrl(url: string): GitHubRepoInfo | null {
    try {
      // Handle various GitHub URL formats
      const patterns = [
        /github\.com\/([^\/]+)\/([^\/]+?)(?:\.git)?$/i, // https://github.com/owner/repo or .git
        /github\.com\/([^\/]+)\/([^\/]+)/i, // https://github.com/owner/repo/...
      ];

      for (const pattern of patterns) {
        const match = url.match(pattern);
        if (match) {
          return {
            owner: match[1],
            repo: match[2].replace(/\.git$/, ""),
            url: url,
          };
        }
      }
      return null;
    } catch (error) {
      console.error(`Error parsing GitHub URL: ${url}`, error);
      return null;
    }
  }

  /** #95: folds a response's rate-limit headers into the state. Runs on every response, ok or not. */
  private readRateLimit(response: Response): void {
    const remaining = headerInt(response, "x-ratelimit-remaining");
    const reset = headerInt(response, "x-ratelimit-reset");
    const limit = headerInt(response, "x-ratelimit-limit");
    if (remaining !== null) this.rateLimit.remaining = remaining;
    if (reset !== null) this.rateLimit.reset = reset;
    if (limit !== null) this.rateLimit.limit = limit;
  }

  /** #95: removes the token from text bound for a log or the ledger, should a message echo it. */
  private redact(text: string): string {
    return this.token === "" ? text : text.split(this.token).join("[redacted]");
  }

  /**
   * Verify GitHub token and check rate limits (authenticated mode only)
   * #95: a failure logs its status and rate-limit headers (or error class) and keeps them in
   * `verifyFailure`; the outcome is unchanged: any non-2xx or throw returns false.
   */
  async verifyToken(): Promise<boolean> {
    this.verifyFailure = null;
    try {
      // #95: one 5xx or timeout here would fail the whole shard.
      const init = { headers: this.requestHeaders() };
      const response = await fetchWithRetry(`${this.baseUrl}/rate_limit`, this.signal, init, isServerError);

      if (!response.ok) {
        // #95: the 2026-12-02 shards failed here with no status recorded. Response headers only:
        // the request's Authorization header is never read.
        const headers = VERIFY_FAILURE_HEADERS.flatMap((name) => {
          const value = response.headers.get(name);
          if (value === null && name === "x-github-request-id") return [];
          return [`${name}=${value ?? "absent"}`];
        });
        this.verifyFailure = this.redact(`HTTP ${response.status} ${response.statusText}; ${headers.join(" ")}`);
        console.error(`GitHub token check failed: ${this.verifyFailure}`);
        return false;
      }

      const data = await response.json();
      this.rateLimit = {
        remaining: data.resources.core.remaining,
        reset: data.resources.core.reset,
        limit: data.resources.core.limit ?? null,
      };

      console.log(`✅ GitHub token verified`);
      console.log(`   Rate limit: ${this.rateLimit.remaining}/${this.rateLimit.limit}`);
      console.log(
        `   Resets at: ${new Date((this.rateLimit.reset ?? 0) * 1000).toLocaleString()}`
      );

      return true;
    } catch (error) {
      // #95: name the error class (TimeoutError, TypeError for a network failure) in the log.
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.verifyFailure = this.redact(`fetch threw ${detail}`);
      console.error(`GitHub token check failed: ${this.verifyFailure}`);
      return false;
    }
  }

  /**
   * Make GitHub API request. A 403 or 429 throws GitHubRateLimitError; it is never a value.
   * #95: `notFound` is thrown on a 404 when given; without it a 404 is a plain failure.
   */
  private async githubRequest(endpoint: string, notFound?: () => Error): Promise<any> {
    // #95: no sleep on a low budget; the budget guard stops the run instead of waiting out a reset.
    const init = { headers: this.requestHeaders() };
    const response = await fetchWithRetry(`${this.baseUrl}${endpoint}`, this.signal, init, isServerError);

    this.readRateLimit(response);

    if (response.status === 403 || response.status === 429) {
      // #95: Retry-After (secondary limit) closes the budget until it passes.
      const retryAfter = headerInt(response, "retry-after");
      if (retryAfter !== null) {
        this.rateLimit.remaining = 0;
        this.rateLimit.reset = Math.ceil(Date.now() / 1000) + retryAfter;
      }
      throw new GitHubRateLimitError(
        response.status,
        retryAfter === null ? response.statusText : `retry-after ${retryAfter}s`
      );
    }

    // #95: only the caller that passes `notFound` (the repo call) turns a 404 into not_found.
    if (response.status === 404 && notFound) throw notFound();

    if (!response.ok) {
      throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    }

    return response.json();
  }

  /**
   * Get commit count for last 30 days. Throws on any failed call (#95: no stored 0).
   */
  private async getCommitCount30d(owner: string, repo: string): Promise<number> {
    const since = new Date();
    since.setDate(since.getDate() - 30);

    const commits = await this.githubRequest(
      `/repos/${owner}/${repo}/commits?since=${since.toISOString()}&per_page=100`
    );

    return listLength(commits);
  }

  /**
   * Get contributors count. Throws on any failed call (#95: no stored 0).
   */
  private async getContributorsCount(owner: string, repo: string): Promise<number> {
    const contributors = await this.githubRequest(
      `/repos/${owner}/${repo}/contributors?per_page=1&anon=true`
    );

    // GitHub doesn't return total count in response body, need to parse Link header
    // For now, just return array length for first page
    return listLength(contributors);
  }

  /**
   * Collect all metrics for a repository; throws on any failed call (#95).
   * Without a token only `GET /repos/{o}/{r}` runs and the commit and contributor fields are absent.
   * #95: a 404 on the repo call throws GitHubRepoNotFoundError.
   */
  async fetchMetrics(owner: string, repo: string): Promise<GitHubMetrics> {
    console.log(`   Fetching repo data...`);
    const repoData = await this.githubRequest(
      `/repos/${owner}/${repo}`,
      () => new GitHubRepoNotFoundError(owner, repo)
    );

    const metrics: GitHubMetrics = {
      stars: requiredCount(repoData, "stargazers_count"),
      forks: requiredCount(repoData, "forks_count"),
      watchers: requiredCount(repoData, "watchers_count"),
      open_issues: requiredCount(repoData, "open_issues_count"),
      subscribers_count: requiredCount(repoData, "subscribers_count"),
      created_at: repoData.created_at,
      updated_at: repoData.updated_at,
      pushed_at: repoData.pushed_at,
      language: repoData.language,
      has_issues: repoData.has_issues || false,
      has_wiki: repoData.has_wiki || false,
      last_updated: new Date().toISOString(),
    };

    if (this.authenticated) {
      console.log(`   Fetching commit count (30 days)...`);
      metrics.commit_count_30d = await this.getCommitCount30d(owner, repo);

      console.log(`   Fetching contributors count...`);
      metrics.contributors_count = await this.getContributorsCount(owner, repo);
    }

    return metrics;
  }

  /**
   * CLI form of fetchMetrics: logs a failure and returns null.
   */
  async collectMetrics(owner: string, repo: string): Promise<GitHubMetrics | null> {
    try {
      return await this.fetchMetrics(owner, repo);
    } catch (error) {
      console.error(`   ❌ Failed to collect metrics: ${error}`);
      return null;
    }
  }

  /**
   * Find all GitHub URLs in tool data, in `GITHUB_URL_PATHS` order.
   */
  findGitHubUrls(toolData: any): string[] {
    const urls: string[] = [];
    for (const path of GITHUB_URL_PATHS) {
      let value: unknown = toolData;
      for (const key of path.split(".")) {
        value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
      }
      if (typeof value === "string" && value.includes("github.com")) {
        urls.push(value);
      }
    }
    return urls;
  }
}

const LEGACY_URL_FIELDS = [
  "github_url",
  "repository",
  "source_code_url",
  "repo_url",
  "github",
  "code_repository",
  "homepage",
];

/**
 * Dotted `tools.data` paths searched for a GitHub URL; the first parseable URL wins.
 * #95: the CLI's original fields (top level, then `info.*`) come first, so a tool that
 * already resolved keeps its repo. The last four are where the app itself stores a tool's
 * repo (`github_repo`, `info.links.github`, `info.github_repo`, `info.technical.github_repo`;
 * read by `app/api/tools/[slug]/json/route.ts` and `scripts/migrate-tool-data-to-top-level.ts`).
 * The collector never looked there, so the 2026-11-01 run found a URL for 4 of 193 tools.
 * The metrics-history check counts eligible tools from this same list.
 */
export const GITHUB_URL_PATHS: readonly string[] = [
  ...LEGACY_URL_FIELDS,
  ...LEGACY_URL_FIELDS.map((field) => `info.${field}`),
  "github_repo",
  "info.github_repo",
  "info.links.github",
  "info.technical.github_repo",
];

