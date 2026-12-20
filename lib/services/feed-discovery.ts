/**
 * Vendor feeds as a discovery source (#516).
 *
 * Why: the search passes miss first-party posts of the tracked tools. Ten vendor feeds list them
 * with a date, at no search credit.
 * What: `fetchDiscoveryFeeds` reads DISCOVERY_FEEDS at the same time and returns the dated, recent
 * items whose link is on the feed's own hosts, plus one report per feed. It never rejects: a feed
 * that fails gives 0 items and a status. `selectFeedCandidates` then applies the feed scope rule,
 * removes articles a search pass already offers, caps the rest and returns the merged list.
 * Reports hold counts and a status only, never item text or an item URL (#493).
 * Test: `tests/unit/feed-discovery-516.test.ts`, `tests/unit/feed-pipeline-516.test.ts`.
 */

import { buildFeedScopeRule } from "./candidate-prefilter";
import { cleanFeedText, FeedFormatError, parseRss, type RssItem } from "./feed-parser";
import { fetchPublicHtml, PageFetchRefusedError } from "./public-page-fetch";
import type { TavilySearchResult } from "./tavily-search.service";
import { dedupeByIdentity, sameArticle, stripUserinfo } from "./url-identity";

export interface DiscoveryFeed {
  name: string;
  url: string;
  /** The only hosts an item link may have. */
  hosts: readonly string[];
}

/** Each URL answered 200 with dated RSS 2.0 on 2026-12-20; see tests/fixtures/feeds-516. */
export const DISCOVERY_FEEDS: readonly DiscoveryFeed[] = [
  { name: "github", url: "https://github.blog/feed/", hosts: ["github.blog", "blog.github.com"] },
  { name: "openai", url: "https://openai.com/news/rss.xml", hosts: ["openai.com"] },
  { name: "claude", url: "https://claude.com/resources/articles/rss.xml", hosts: ["claude.com"] },
  { name: "google", url: "https://blog.google/innovation-and-ai/technology/ai/rss/", hosts: ["blog.google"] },
  { name: "replit", url: "https://replit.com/blog/feed.xml", hosts: ["replit.com", "blog.replit.com"] },
  { name: "lovable", url: "https://lovable.dev/blog/rss.xml", hosts: ["lovable.dev"] },
  { name: "zed", url: "https://zed.dev/blog.rss", hosts: ["zed.dev"] },
  { name: "mistral", url: "https://mistral.ai/news/rss", hosts: ["mistral.ai"] },
  { name: "jetbrains", url: "https://blog.jetbrains.com/ai/feed/", hosts: ["blog.jetbrains.com"] },
  { name: "sourcegraph", url: "https://sourcegraph.com/blog/feed.rss", hosts: ["sourcegraph.com"] },
];

export const FEED_LIMITS = {
  /** One feed: DNS, redirects and body. */
  feedTimeoutMs: 5_000,
  /** The whole stage. */
  stageTimeoutMs: 10_000,
  windowDays: 2,
  itemsPerFeed: 30,
  /** Feed candidates entering one run, after scope. */
  candidatesPerRun: 10,
  /** An item link, as listed and as normalised. */
  linkChars: 2_048,
  titleChars: 300,
  /** Same bound as a Tavily result's `description`. */
  snippetChars: 500,
} as const;

const FEED_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; AINewsBot/1.0)",
  Accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.1",
};
const MS_PER_DAY = 86_400_000;

/** `http_<code>` is a non-2xx answer; `refused` a non-public address, a non-http(s) redirect or too many redirects. */
export type FeedStatus =
  | "ok"
  | "timeout"
  | "not_a_feed"
  | "malformed_xml"
  | "too_large"
  | "refused"
  | "failed"
  | `http_${string}`;

/** Where one feed's items went. `items = undated + futureDated + read + items past the read cap`. */
export interface FeedReport {
  status: FeedStatus;
  items: number;
  undated: number;
  futureDated: number;
  /** The newest dated items, at most `itemsPerFeed`. */
  read: number;
  tooOld: number;
  badLink: number;
  offTopic: number;
  /** The same article as another feed item, or as a search result its pass keeps. */
  duplicate: number;
  overCap: number;
  entered: number;
}
export type FeedReports = Record<string, FeedReport>;

/** A feed item in the shape of a search result; `feed` names its source. */
export type FeedCandidate = TavilySearchResult & { feed: string };
export interface FeedFetch {
  items: FeedCandidate[];
  reports: FeedReports;
}

const emptyReport = (status: FeedStatus): FeedReport => ({
  status,
  items: 0,
  undated: 0,
  futureDated: 0,
  read: 0,
  tooOld: 0,
  badLink: 0,
  offTopic: 0,
  duplicate: 0,
  overCap: 0,
  entered: 0,
});

class FeedTimeoutError extends Error {}

/** Rejects after `ms`, also when the work ignores its own abort signal (a stalled body). */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FeedTimeoutError()), ms);
  });
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}

function failureStatus(error: unknown): FeedStatus {
  if (error instanceof FeedFormatError) return error.status;
  if (error instanceof PageFetchRefusedError) return /body over/.test(error.message) ? "too_large" : "refused";
  if (error instanceof FeedTimeoutError) return "timeout";
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
    const http = /^Failed to fetch URL: (\d{3})/.exec(error.message);
    if (http) return `http_${http[1]}`;
  }
  return "failed";
}

/**
 * The item's link without userinfo, or null unless it is http(s) on one of `hosts` at the default port
 * and at most `linkChars` long.
 */
function itemUrl(link: string | undefined, hosts: readonly string[]): string | null {
  // #516: checked before any URL parsing; comparing one 2 MB link with the search results hung the run.
  const listed = (link ?? "").trim();
  if (listed.length > FEED_LIMITS.linkChars) return null;
  try {
    const url = new URL(listed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.port !== "" || !hosts.includes(url.hostname.replace(/^www\./, ""))) return null;
    const normalised = stripUserinfo(url.href);
    // Percent-encoding can make the parsed link longer than the listed one.
    return normalised.length > FEED_LIMITS.linkChars ? null : normalised;
  } catch {
    return null;
  }
}

/** Applies the date, count and link rules to one parsed feed. */
export function readFeedItems(
  feed: DiscoveryFeed,
  parsed: readonly RssItem[],
  nowMs: number
): { items: FeedCandidate[]; report: FeedReport } {
  const report = { ...emptyReport("ok"), items: parsed.length };
  const dated: Array<{ item: RssItem; ms: number }> = [];
  for (const item of parsed) {
    const ms = Date.parse(item.pubDate ?? "");
    if (Number.isNaN(ms)) report.undated++;
    else if (ms > nowMs) report.futureDated++;
    else dated.push({ item, ms });
  }
  const newest = dated.sort((a, b) => b.ms - a.ms).slice(0, FEED_LIMITS.itemsPerFeed);
  report.read = newest.length;
  const items: FeedCandidate[] = [];
  for (const { item, ms } of newest) {
    if (nowMs - ms > FEED_LIMITS.windowDays * MS_PER_DAY) {
      report.tooOld++;
      continue;
    }
    const url = itemUrl(item.link, feed.hosts);
    if (url === null) {
      report.badLink++;
      continue;
    }
    const snippet = cleanFeedText(item.description, FEED_LIMITS.snippetChars);
    items.push({
      feed: feed.name,
      title: cleanFeedText(item.title, FEED_LIMITS.titleChars) || "Untitled",
      url,
      description: snippet,
      content: snippet,
      source: new URL(url).hostname.replace(/^www\./, ""),
      publishedDate: new Date(ms).toISOString(),
      score: 0,
      // Never "recency": that tag skips the freshness gate.
      discoveredVia: "window",
    });
  }
  return { items, report };
}

/** See this file's header. Feeds run at the same time, so one slow feed delays no other. */
export async function fetchDiscoveryFeeds(
  options: {
    nowMs?: number;
    feeds?: readonly DiscoveryFeed[];
    feedTimeoutMs?: number;
    stageTimeoutMs?: number;
  } = {}
): Promise<FeedFetch> {
  const {
    nowMs = Date.now(),
    feeds = DISCOVERY_FEEDS,
    feedTimeoutMs = FEED_LIMITS.feedTimeoutMs,
    stageTimeoutMs = FEED_LIMITS.stageTimeoutMs,
  } = options;
  // All feeds start together, so the smaller limit bounds each feed and the stage.
  const timeoutMs = Math.min(feedTimeoutMs, stageTimeoutMs);
  const read = await Promise.all(
    feeds.map(async (feed) => {
      try {
        const body = await withTimeout(fetchPublicHtml(feed.url, { headers: FEED_HEADERS, timeoutMs }), timeoutMs);
        return readFeedItems(feed, parseRss(body), nowMs);
      } catch (error) {
        return { items: [], report: emptyReport(failureStatus(error)) };
      }
    })
  );
  return {
    items: read.flatMap((r) => r.items),
    reports: Object.fromEntries(feeds.map((feed, i) => [feed.name, read[i].report])),
  };
}

/**
 * Why: a feed item needs a stricter scope rule than a search result, and one article must stay one
 * candidate, judged by the search pass's rule when that pass keeps it.
 * What: `scoped` is every feed item naming a tracked tool or AI-coding term; `entered` the newest of
 * them, at most `candidatesPerRun`, that no kept search result already covers. `merged` is the
 * search results plus `entered`; a search copy `searchKeeps` refuses gives way to its feed copy.
 * Adds the drop counts to `fetched.reports`.
 */
export function selectFeedCandidates<S extends { url: string }>(
  fetched: FeedFetch,
  searchResults: readonly S[],
  toolNames: readonly string[],
  searchKeeps: (result: S) => boolean
): { scoped: FeedCandidate[]; entered: FeedCandidate[]; merged: Array<S | FeedCandidate> } {
  const inScope = buildFeedScopeRule(toolNames);
  const reportOf = (item: FeedCandidate): FeedReport => fetched.reports[item.feed];
  const scoped = fetched.items.filter((item) => {
    if (inScope(item)) return true;
    reportOf(item).offTopic++;
    return false;
  });
  const { kept, dropped } = dedupeByIdentity(scoped);
  for (const item of dropped) reportOf(item).duplicate++;
  const newestFirst = kept.sort((a, b) => Date.parse(b.publishedDate ?? "") - Date.parse(a.publishedDate ?? ""));
  const entered: FeedCandidate[] = [];
  const replaced = new Set<S>();
  for (const item of newestFirst) {
    const copies = searchResults.filter((result) => sameArticle(result.url, item.url));
    if (copies.some(searchKeeps)) {
      reportOf(item).duplicate++;
    } else if (entered.length >= FEED_LIMITS.candidatesPerRun) {
      reportOf(item).overCap++;
    } else {
      reportOf(item).entered++;
      entered.push(item);
      for (const copy of copies) replaced.add(copy);
    }
  }
  return { scoped, entered, merged: [...searchResults.filter((r) => !replaced.has(r)), ...entered] };
}
