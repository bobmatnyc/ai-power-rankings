/**
 * Pre-LLM candidate prefilter (#537).
 *
 * Why: the 2026-12-06/07/08 daily runs added 0 articles. The recency pass
 * reuses the tool-anchored query with `time_range: 'day'`, and on quiet days
 * Tavily fills it with general AI business news (17 of the 20 off-topic items
 * on 12-05 and 12-08). Index, archive and homepage results from the window
 * passes also reached the LLM scorer. Each cost a fetch and a paid score and
 * was rejected.
 * What: two pure rules, run on the merged results before any LLM call.
 * `indexPageRule` drops listing pages from every pass. The coding-scope rule
 * (#516: every pass, not only recency) drops a result unless its title or URL names
 * a tracked tool or an AI-coding term, or its host is a vendor domain. The snippet is
 * not read: a snippet that names a coding term made general business news pass the
 * recency rule (#516). Each drop carries its
 * own reason so the caller records it in candidate_outcomes.
 * Test: `tests/unit/candidate-prefilter-537.test.ts`.
 */

import { TOOL_VENDOR_DOMAINS } from "./discovery-domains"; // #516
import { isAmbiguousToolName, searchTermsFor } from "./discovery-queries";
import { canonicalHost } from "./url-identity"; // #516

/** Why `indexPageRule` classed a result as a listing page, not an article. */
export type IndexPageRule =
  | "homepage"
  | "listing_path"
  | "paged_listing"
  | "archive_title"
  | "section_title"
  // #537: run 7794534b scored a LinkedIn post, a news section front and a slugless changelog root.
  | "social_post"
  | "section_front"
  | "slugless_root";

/** The fields the rules read. Every field is optional: a missing one never matches. */
export interface PrefilterCandidate {
  url?: string;
  title?: string;
  description?: string;
  content?: string;
  discoveredVia?: "recency" | "window";
  /** #537: set by the Tavily merge. #516: no longer read; the scope rule applies to every pass. */
  alsoInWindowPass?: boolean;
}

export type PrefilterOutcome = "skipped_index_page" | "skipped_off_topic";
// #516: the rule applies to every pass now, so the reason no longer says "recency".
export const OFF_TOPIC_REASON = "not_coding_scoped";

/** Words a site uses as the title or path of a section front page. Lowercase. */
const SECTION_WORDS: ReadonlySet<string> = new Set([
  "home",
  "blog",
  "news",
  "newsroom",
  "engineering",
  "research",
  "press",
  "articles",
  "posts",
  "stories",
  "insights",
  "updates",
  "latest",
  "latest news",
  "all posts",
  // #537: release-log roots; also matched as the last path segment (SLUGLESS_ROOT_WORDS).
  "changelog",
  "releases",
  "whats-new",
]);

/**
 * #537: a path ending in one of these is the root of a release log
 * (`/changelog`, `/acme/cli/releases`), never an entry under it. Lowercase.
 */
const SLUGLESS_ROOT_WORDS: ReadonlySet<string> = new Set(["changelog", "releases", "whats-new"]);

/** #537: per-host single segments that are an index root (`openai.com/index/`). */
const HOST_ROOT_SEGMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([["openai.com", new Set(["index"])]]);

/**
 * #537: news hosts whose articles always sit two or more segments deep
 * (`/2026/12/10/slug/`, `/ai/slug`), so a single-segment path is a section front.
 */
const NEWS_SECTION_HOSTS: ReadonlySet<string> = new Set([
  "theregister.com",
  "techcrunch.com",
  "theverge.com",
  "venturebeat.com",
  "arstechnica.com",
]);

/** #537: LinkedIn paths that hold a member post or feed item, not news. */
const LINKEDIN_SOCIAL_SEGMENTS: ReadonlySet<string> = new Set(["posts", "pulse", "feed"]);

/** True when `host` is `domain` or a subdomain of it. */
function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Path segments that open a taxonomy listing (`/tag/ai/`, `/category/x/`). */
const LISTING_SEGMENTS: ReadonlySet<string> = new Set([
  "tag",
  "tags",
  "category",
  "categories",
  "topic",
  "topics",
  "author",
  "authors",
  "archive",
  "archives",
]);

const LOCALE_SEGMENT = /^[a-z]{2}(?:-[a-z]{2})?$/i;
const TITLE_SEPARATOR = /\s+[-–—|\\·]\s+|\s*[|\\·]\s*/;
const SEP = String.raw`[-–—|\\·:]`;
const PAGED_TITLE = new RegExp(String.raw`(?:^|${SEP}\s*)page\s+\d+(?:\s+of\s+\d+)?\s*(?:$|${SEP})`, "i");
// Plural only: "Court sides with Internet Archive - The Verge" is an article.
const ARCHIVE_TITLE = new RegExp(String.raw`\barchives\s*(?:$|${SEP})`, "i");

function urlRule(url: string): IndexPageRule | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0).map((s) => s.toLowerCase());
  if (segments.length === 0 || (segments.length === 1 && LOCALE_SEGMENT.test(segments[0]))) return "homepage";
  if (/^\d+$/.test(parsed.searchParams.get("page") ?? "")) return "listing_path";
  for (let i = 0; i < segments.length; i++) {
    if (LISTING_SEGMENTS.has(segments[i])) return "listing_path";
    if (segments[i] === "page" && /^\d+$/.test(segments[i + 1] ?? "")) return "listing_path";
  }
  // #537: a release-log root at the path end (`/changelog`, `/acme/cli/releases/`), checked before
  // SECTION_WORDS so the drop names its own reason; `/changelog/some-feature` does not end in one.
  const host = parsed.hostname.toLowerCase();
  if (SLUGLESS_ROOT_WORDS.has(segments[segments.length - 1])) return "slugless_root";
  // A section front page: `/engineering`, `/en/blog`, `/research/`.
  const rest = LOCALE_SEGMENT.test(segments[0]) ? segments.slice(1) : segments;
  if (rest.length === 1 && SECTION_WORDS.has(rest[0])) return "listing_path";
  // #537: a member post or feed item on LinkedIn, host-anchored so `/posts/<slug>` elsewhere is kept.
  if (hostIs(host, "linkedin.com") && LINKEDIN_SOCIAL_SEGMENTS.has(segments[0])) return "social_post";
  // #537: a single segment with nothing after it on a news host is a section front. Counts the
  // full path, not `rest`: a two-letter category (`/ai/<slug>`) is not a locale there.
  if (segments.length === 1 && [...NEWS_SECTION_HOSTS].some((d) => hostIs(host, d))) return "section_front";
  // #537: a host's slugless index root (`openai.com/index/`), never `openai.com/index/<slug>`.
  for (const [domain, roots] of HOST_ROOT_SEGMENTS) {
    if (rest.length === 1 && hostIs(host, domain) && roots.has(rest[0])) return "slugless_root";
  }
  return null;
}

function titleRule(title: string): IndexPageRule | null {
  const text = title.trim();
  if (text.length === 0) return null;
  if (PAGED_TITLE.test(text)) return "paged_listing";
  if (ARCHIVE_TITLE.test(text)) return "archive_title";
  // "Engineering", "Home \ Anthropic", "Blog | Cursor": a section word plus at most a short site name.
  const parts = text.split(TITLE_SEPARATOR).map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length > 2) return null;
  const sectionAt = parts.findIndex((p) => SECTION_WORDS.has(p.toLowerCase()));
  if (sectionAt === -1) return null;
  const other = parts[1 - sectionAt];
  if (other === undefined || other.split(/\s+/).length <= 3) return "section_title";
  return null;
}

/**
 * Why: #537 — "Research Archives - The JetBrains Blog", "Engineering" and
 * "Home \ Anthropic" were each fetched and scored as articles.
 * What: Returns the rule that marks the result as a homepage, taxonomy or
 * paged listing, archive or section front page, LinkedIn post, news section
 * front or slugless release-log root (#537), or null for an article. URL
 * rules run first, then title rules. Never throws.
 * Test: `indexPageRule` cases in tests/unit/candidate-prefilter-537.test.ts.
 */
export function indexPageRule(candidate: Pick<PrefilterCandidate, "url" | "title">): IndexPageRule | null {
  const byUrl = typeof candidate.url === "string" ? urlRule(candidate.url) : null;
  if (byUrl) return byUrl;
  return typeof candidate.title === "string" ? titleRule(candidate.title) : null;
}

/**
 * Generic AI-coding terms. Whole words, case-insensitive. Kept to coding
 * vocabulary: "AI", "agent" and "model" alone match the off-topic news too.
 * #537: software development, SWE-bench, agentic, vibe coding and app builder
 * added after review found tool news that named none of the others.
 * #537: bare "Codex" and "open-weight(s)" added after the 14-day replay dropped
 * two ingested articles (a Codex item and an open-weights model release).
 */
const CODING_TERMS =
  /\b(?:cod(?:e|es|er|ers|ing|ebase|ebases)|codex|open[- ]weights?|programm(?:ing|er|ers)|developers?|devtools?|dev tools?|software engineer(?:s|ing)?|software development|SWE-bench|agentic|vibe[- ]cod(?:e|ing)|app builders?|IDEs?|CLI|SDKs?|compilers?|debugg(?:er|ers|ing)|refactor(?:s|ing)?|pull requests?|repos|repositor(?:y|ies)|GitHub|GitLab|copilots?)\b/i;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Tracked names that are everyday English words, so a capitalised bare form
 * fills ordinary headlines ("Talks Continue As Factory Output Slows"). These
 * match through their curated phrases, a version ("Warp 2.0"), or (#537) as the
 * first word of the title or before a release verb ("Lovable raises ...",
 * "Factory ships ..."). Any other tracked name also matches bare when written
 * capitalised ("Cursor ships ..."). A missing entry costs one extra LLM score,
 * never a dropped article.
 */
const COMMON_WORD_TOOL_NAMES: ReadonlySet<string> = new Set([
  "amp",
  "augment",
  "bolt",
  "continue",
  "crush",
  "factory",
  "goose",
  "lovable",
  "tempo",
  "warp",
]);

/** #537: verbs that make a common-word tool name read as the company or product. */
const TOOL_NEWS_VERBS = "raises|launches|ships|releases|unveils";

/** One alternation per phrase, bounded so "Cursor" does not match "precursor". */
function phrasePattern(phrases: readonly string[], flags: string): RegExp | null {
  const clean = phrases.map((p) => p.trim()).filter((p) => p.length > 0);
  if (clean.length === 0) return null;
  return new RegExp(`(?<![\\w])(?:${clean.map(escapeRegExp).join("|")})(?![\\w])`, flags);
}

type ScopeText = Pick<PrefilterCandidate, "title" | "description" | "content">;

/**
 * Why: #516 A2 needs "names a tracked tool" counted apart from "names an AI-coding term",
 * and the scope rule needs their union.
 * What: Builds two predicates over title, description and snippet: `namesTool` (a tracked
 * tool by a phrase the discovery queries use, a capitalised proper noun, a name with a
 * version, or a common-word name as the title's first word or before a release verb) and
 * `codingTerm` (a generic AI-coding term).
 * Test: `buildCodingScopeMatcher` cases in tests/unit/candidate-prefilter-537.test.ts.
 */
export function buildScopeClassifier(toolNames: readonly string[]): {
  namesTool: (candidate: ScopeText) => boolean;
  codingTerm: (candidate: ScopeText) => boolean;
} {
  const phrases = new Set<string>();
  const bareNames = new Set<string>();
  const commonNames = new Set<string>(); // #537
  const allNames = new Set<string>();
  for (const name of toolNames) {
    for (const term of searchTermsFor(name)) phrases.add(term);
    const clean = name.replace(/"/g, "").trim();
    if (clean.length === 0) continue;
    allNames.add(clean);
    // Ambiguous names match bare only case-sensitively, as written in the catalogue.
    if (COMMON_WORD_TOOL_NAMES.has(clean.toLowerCase())) commonNames.add(clean);
    else if (isAmbiguousToolName(clean)) bareNames.add(clean);
  }
  const toolPhrase = phrasePattern([...phrases], "i");
  const bareName = phrasePattern([...bareNames], "");
  const versioned =
    allNames.size > 0
      ? new RegExp(`(?<![\\w])(?:${[...allNames].map(escapeRegExp).join("|")})\\s+v?\\d`, "i")
      : null;
  // #537: common-word names, case-sensitive, as the title's first word or before a release verb.
  const commonAlternation = [...commonNames].map(escapeRegExp).join("|");
  const commonLead = commonNames.size > 0 ? new RegExp(`^(?:${commonAlternation})(?![\\w])`) : null;
  const commonVerb =
    commonNames.size > 0
      ? new RegExp(`(?<![\\w])(?:${commonAlternation})\\s+(?:${TOOL_NEWS_VERBS})(?![\\w])`)
      : null;

  const textOf = (candidate: ScopeText): string =>
    [candidate.title, candidate.description, candidate.content]
      .filter((t): t is string => typeof t === "string")
      .join("\n");

  return {
    namesTool: (candidate) => {
      const text = textOf(candidate);
      if (text.length === 0) return false;
      if ([toolPhrase, bareName, versioned, commonVerb].some((pattern) => pattern?.test(text) ?? false)) return true;
      return typeof candidate.title === "string" && (commonLead?.test(candidate.title.trim()) ?? false);
    },
    codingTerm: (candidate) => CODING_TERMS.test(textOf(candidate)),
  };
}

/**
 * Why: #537 — the recency pass must keep tracked-tool news ("Cursor 3.0") and
 * drop general AI business news, using only what discovery returned.
 * What: A predicate over title, description and snippet that is true when the text names an
 * AI-coding term or a tracked tool (see buildScopeClassifier).
 * Test: `buildCodingScopeMatcher` cases in tests/unit/candidate-prefilter-537.test.ts.
 */
export function buildCodingScopeMatcher(toolNames: readonly string[]): (candidate: ScopeText) => boolean {
  const { namesTool, codingTerm } = buildScopeClassifier(toolNames);
  return (candidate) => codingTerm(candidate) || namesTool(candidate);
}

/**
 * #516: the URL as words (`/index/gpt-5-6` becomes `index gpt 5 6`), so the scope matcher can read a
 * slug. `pathOnly` leaves the host out.
 */
function urlWords(url: string, pathOnly = false): string {
  try {
    const parsed = new URL(url);
    return decodeURIComponent(pathOnly ? parsed.pathname : `${parsed.hostname} ${parsed.pathname}`).replace(/[-_/.]+/g, " ").trim();
  } catch {
    return "";
  }
}

/** #516: true when the URL's host is a vendor first-party domain (or a subdomain of one). */
export function isVendorHost(url: string): boolean {
  try {
    const host = canonicalHost(new URL(url).hostname); // #516: blog.github.com is github.blog
    return TOOL_VENDOR_DOMAINS.some((domain) => hostIs(host, domain));
  } catch {
    return false;
  }
}

/**
 * Why: #516 — every item of a vendor feed is on a vendor host, so the host says nothing about the item;
 * 110 of 146 feed items in one week passed on it, mostly customer stories.
 * What: A predicate that is true when the title or the URL path names a tracked tool or an AI-coding
 * term. The host name is not read: `github` or `replit` in it would pass every item of that feed.
 * Test: `feed scope` cases in tests/unit/feed-discovery-516.test.ts.
 */
export function buildFeedScopeRule(toolNames: readonly string[]): (item: { title: string; url: string }) => boolean {
  const matches = buildCodingScopeMatcher(toolNames);
  return ({ title, url }) => matches({ title: `${title}\n${urlWords(url, true)}` });
}

export interface PrefilterDrop<T> {
  item: T;
  outcome: PrefilterOutcome;
  /** An IndexPageRule, or OFF_TOPIC_REASON. */
  reason: string;
}

/** #516: one candidate the scope rule evaluated, with the two signals A2 counts. */
export interface ScopeEvaluation<T> {
  item: T;
  vendorDomain: boolean;
  namesTrackedTool: boolean;
}

/**
 * Why: #537 — both rules must run before any LLM call and every drop must be
 * recorded, never lost. #516: the 2026-12-19 run assessed 18 candidates and 11 scored below
 * 5 on relevance; primary and vendor results were never scope-checked.
 * What: Splits `items` into `kept` and `dropped`, both in input order. The index-page rule
 * applies to every item. The coding-scope rule applies to every item that passes it: kept
 * when the title or URL words name a tracked tool or an AI-coding term (the snippet is never
 * read, for any pass), or the host is a vendor domain. A vendor host is kept without a text match
 * because the vendor pass and the vendor domain list exist to feed the scorer first-party
 * pages. Fail open: if the scope rule throws for an item, the item is kept and counted in
 * `scopeErrors`. `evaluated` lists each item the scope rule saw, for the per-pass A2 counts.
 * Test: `prefilterCandidates` cases in tests/unit/candidate-prefilter-537.test.ts and
 * tests/unit/coding-scope-all-passes-516.test.ts.
 */
export function prefilterCandidates<T extends PrefilterCandidate>(
  items: readonly T[],
  toolNames: readonly string[]
): { kept: T[]; dropped: Array<PrefilterDrop<T>>; evaluated: Array<ScopeEvaluation<T>>; scopeErrors: number } {
  const kept: T[] = [];
  const dropped: Array<PrefilterDrop<T>> = [];
  const evaluated: Array<ScopeEvaluation<T>> = [];
  let scopeErrors = 0;
  let classifier: ReturnType<typeof buildScopeClassifier> | null = null;
  try {
    classifier = buildScopeClassifier(toolNames);
  } catch {
    classifier = null; // every item below counts as a scope error and is kept
  }
  for (const item of items) {
    const rule = indexPageRule(item);
    if (rule) {
      dropped.push({ item, outcome: "skipped_index_page", reason: rule });
      continue;
    }
    try {
      if (!classifier) throw new Error("scope classifier unavailable");
      const vendorDomain = typeof item.url === "string" && isVendorHost(item.url);
      // #516: title and URL words only, for every pass. The recency snippet is no longer read: a
      // 2026-12-18/19 replay kept 14 business-news items on a snippet match, all scoring 0-3.
      const text: ScopeText = {
        title: [item.title, typeof item.url === "string" ? urlWords(item.url) : ""].filter(Boolean).join("\n"),
      };
      const namesTrackedTool = classifier.namesTool(text);
      evaluated.push({ item, vendorDomain, namesTrackedTool });
      if (vendorDomain || namesTrackedTool || classifier.codingTerm(text)) kept.push(item);
      else dropped.push({ item, outcome: "skipped_off_topic", reason: OFF_TOPIC_REASON });
    } catch {
      scopeErrors++;
      kept.push(item);
    }
  }
  return { kept, dropped, evaluated, scopeErrors };
}
