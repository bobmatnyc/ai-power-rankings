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
 * drops a result only the recency pass returned when its title and snippet
 * name no tracked tool and no AI-coding term. A result a window pass also
 * returned (`alsoInWindowPass`, set by the Tavily merge) and every window or
 * vendor result are left to the scorer. Each drop carries its own reason so the
 * caller records it in candidate_outcomes.
 * Test: `tests/unit/candidate-prefilter-537.test.ts`.
 */

import { isAmbiguousToolName, searchTermsFor } from "./discovery-queries";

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
  /** #537: a window pass also returned this URL; the off-topic rule skips it. */
  alsoInWindowPass?: boolean;
}

export type PrefilterOutcome = "skipped_index_page" | "skipped_off_topic";
export const OFF_TOPIC_REASON = "recency_not_coding_scoped";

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

/**
 * Why: #537 — the recency pass must keep tracked-tool news ("Cursor 3.0") and
 * drop general AI business news, using only what discovery returned.
 * What: Builds a predicate over title, description and snippet. It is true when
 * the text names an AI-coding term, a tracked tool by a phrase the discovery
 * queries use (`searchTermsFor`), a tracked name written as a capitalised
 * proper noun ("Cursor ships ..."), or a tracked name followed by a version
 * ("Warp 2.0"). A name in COMMON_WORD_TOOL_NAMES matches bare only as the
 * first word of the title or before a TOOL_NEWS_VERBS verb (#537).
 * Test: `buildCodingScopeMatcher` cases in tests/unit/candidate-prefilter-537.test.ts.
 */
export function buildCodingScopeMatcher(
  toolNames: readonly string[]
): (candidate: Pick<PrefilterCandidate, "title" | "description" | "content">) => boolean {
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

  return (candidate) => {
    const text = [candidate.title, candidate.description, candidate.content]
      .filter((t): t is string => typeof t === "string")
      .join("\n");
    if (text.length === 0) return false;
    if ([CODING_TERMS, toolPhrase, bareName, versioned, commonVerb].some((pattern) => pattern?.test(text) ?? false)) {
      return true;
    }
    return typeof candidate.title === "string" && (commonLead?.test(candidate.title.trim()) ?? false);
  };
}

export interface PrefilterDrop<T> {
  item: T;
  outcome: PrefilterOutcome;
  /** An IndexPageRule, or OFF_TOPIC_REASON. */
  reason: string;
}

/**
 * Why: #537 — both rules must run before any LLM call and every drop must be
 * recorded, never lost.
 * What: Splits `items` into `kept` and `dropped`, both in input order. The
 * index-page rule applies to every item; the coding-scope rule only to items
 * tagged `recency` that no window pass also returned. Pure: the caller records
 * outcomes and counts.
 * Test: `prefilterCandidates` cases in tests/unit/candidate-prefilter-537.test.ts.
 */
export function prefilterCandidates<T extends PrefilterCandidate>(
  items: readonly T[],
  toolNames: readonly string[]
): { kept: T[]; dropped: Array<PrefilterDrop<T>> } {
  const isCodingScoped = buildCodingScopeMatcher(toolNames);
  const kept: T[] = [];
  const dropped: Array<PrefilterDrop<T>> = [];
  for (const item of items) {
    const rule = indexPageRule(item);
    if (rule) {
      dropped.push({ item, outcome: "skipped_index_page", reason: rule });
    } else if (item.discoveredVia === "recency" && item.alsoInWindowPass !== true && !isCodingScoped(item)) {
      // #537: recency-only; a URL a window pass also returned goes to the scorer.
      dropped.push({ item, outcome: "skipped_off_topic", reason: OFF_TOPIC_REASON });
    } else {
      kept.push(item);
    }
  }
  return { kept, dropped };
}
