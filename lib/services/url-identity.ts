/**
 * Article URL identity for the daily pipeline (#516).
 *
 * Why: one article reaches the pipeline under many URLs. The 2026-12-19 run
 * re-assessed or re-rejected five openai.com pages that differed by `?src=`,
 * `?cmid=`, a `#main` fragment or an `/es-419/` and `/de-DE/` prefix; the
 * 2026-12-20 run inserted the same JetBrains post twice
 * (`/blog/2026/12/15/<slug>` and `/zh-hans/blog/2026/12/16/<slug>`). The raw-URL
 * comparisons in the in-run dedup, the duplicate-article check and the rejected-URL
 * memory missed all of them.
 * What: two URLs are the same article when their `urlIdentityKey` is equal. The
 * key ignores scheme, `www.`, a host alias (`blog.github.com` is `github.blog`), userinfo, fragment, trailing slash, letter case,
 * tracking and referral parameters and a leading locale path segment. A query
 * parameter that is not a tracking parameter (`?id=`, `?p=`) stays in the key.
 * They are also the same article when one post was re-dated and re-localised:
 * equal host, path prefix and long dated slug, DIFFERENT locale prefix, and dates
 * within DATED_SLUG_MAX_GAP_DAYS (see below). `UrlIdentityIndex` is the set built
 * on both rules. `stripUserinfo` is the only function that returns a
 * URL: the stored `source_url` keeps its own case, locale and path.
 * Test: `tests/unit/url-identity-516.test.ts`.
 */

/** One site under two hosts: github.blog redirects to blog.github.com. */
const HOST_ALIASES: ReadonlyMap<string, string> = new Map([["blog.github.com", "github.blog"]]);

/** `host` in lowercase, with an alias replaced by the site's main host. */
export function canonicalHost(host: string): string {
  const lower = host.toLowerCase();
  return HOST_ALIASES.get(lower) ?? lower;
}

/** Tracking and referral parameters dropped from the identity key. `utm_*` is matched by prefix. */
const TRACKING_PARAMS: ReadonlySet<string> = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "igshid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "ref_url",
  "referrer",
  "src",
  "cmid",
  "cmpid",
  // Language selector (`?hl=en`), the query form of the locale prefix; it names a rendition, not an article.
  "hl",
  "s_cid",
  "_hsenc",
  "_hsmi",
  "trk",
]);

/**
 * Language codes read as a locale when followed by a region or script
 * (`de-DE`, `es-419`, `zh-hans`). Codes that are also common words or section
 * names (`my`, `no`, `is`, `as`, `to`, `or`) are left out.
 */
const REGION_FORM_LANGS: ReadonlySet<string> = new Set(
  "en es fr de it pt ja ko zh ru nl pl tr ar sv da fi cs uk hr vi th hu ro el nb nn he id hi".split(" ")
);

/**
 * Language codes read as a locale on their own (`/de/`, `/ja/`). Narrower than
 * REGION_FORM_LANGS: `it`, `uk`, `hr`, `id`, `he`, `hi` and `no` also start a real
 * section ("/uk/politics", "/hr/"), so a bare one is kept in the path. A missed
 * locale costs one extra assessment; a wrong merge hides an article.
 */
const BARE_LANGS: ReadonlySet<string> = new Set(
  "en es fr de pt ja ko zh ru nl pl tr ar sv da fi cs vi th hu ro el nb".split(" ")
);

const REGION_FORM = /^([a-z]{2,3})[-_](?:[a-z]{2}|\d{3}|hans|hant|latn|cyrl)$/i;
const BARE_FORM = /^[a-z]{2}$/i;

/** True when `segment` (the first path segment) is a locale prefix. */
function isLocaleSegment(segment: string): boolean {
  const region = REGION_FORM.exec(segment);
  if (region) return REGION_FORM_LANGS.has(region[1].toLowerCase());
  return BARE_FORM.test(segment) && BARE_LANGS.has(segment.toLowerCase());
}

/**
 * The same post can be republished under a new date and locale (JetBrains:
 * 12-15 and 12-16). Two URLs on one host with the same dated slug are one
 * article only when their locale prefixes differ and their dates are at most this
 * many days apart. With the same locale they are two issues of a daily column.
 */
export const DATED_SLUG_MAX_GAP_DAYS = 2;
/** A dated slug identifies a post only when it is long; `release-notes` recurs, a 6-word title does not. */
const DATED_SLUG_MIN_WORDS = 4;
const DATED_SLUG_MIN_CHARS = 24;
const MS_PER_DAY = 86_400_000;

const isTrackingParam = (name: string): boolean => name.startsWith("utm_") || TRACKING_PARAMS.has(name);

/**
 * Why: the pipeline fetched `https://press@openai.com/...`; Tavily Extract answers 400
 * to userinfo and the stored link is not a working URL.
 * What: Returns `url` without `user:password@`. A URL with no userinfo, or one that
 * does not parse, is returned unchanged, character for character.
 * Test: `stripUserinfo` cases in tests/unit/url-identity-516.test.ts.
 */
export function stripUserinfo(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username === "" && parsed.password === "") return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

interface ParsedIdentity {
  host: string;
  /** The locale prefix, lowercased with `-` (`zh-hans`); "" when the path has none. */
  locale: string;
  /** Path segments after the locale prefix, lowercased. */
  segments: string[];
  /** Query string without tracking parameters, sorted; "" when none remain. */
  query: string;
}

function parseIdentity(url: string): ParsedIdentity | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = canonicalHost(parsed.host.toLowerCase().replace(/^www\./, "")); // #516: host alias
  let segments = parsed.pathname
    .toLowerCase()
    .split("/")
    .filter((s) => s.length > 0);
  // A locale prefix is dropped only when a path remains after it.
  let locale = "";
  if (segments.length > 1 && isLocaleSegment(segments[0])) {
    locale = segments[0].replace("_", "-");
    segments = segments.slice(1);
  }
  const kept = [...parsed.searchParams.entries()]
    .filter(([name]) => !isTrackingParam(name.toLowerCase()))
    .map(([name, value]) => `${name.toLowerCase()}=${value.toLowerCase()}`)
    .sort();
  return { host, locale, segments, query: kept.join("&") };
}

/** `YYYY/MM/DD` at `index` of `segments`, as a UTC day number; null when the three segments are not a date. */
function dateAt(segments: readonly string[], index: number): number | null {
  const [year, month, day] = segments.slice(index, index + 3);
  if (!/^20\d{2}$/.test(year ?? "") || !/^\d{2}$/.test(month ?? "") || !/^\d{2}$/.test(day ?? "")) return null;
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const valid = new Date(ms);
  return valid.getUTCMonth() === Number(month) - 1 && valid.getUTCDate() === Number(day)
    ? Math.floor(ms / MS_PER_DAY)
    : null;
}

/** A long slug under a dated path: `post` is host, path prefix and slug; `day` the path's date. */
interface DatedPost {
  post: string;
  day: number;
  locale: string;
}

function datedPostOf({ host, locale, segments }: ParsedIdentity): DatedPost | null {
  for (let i = 0; i + 3 < segments.length; i++) {
    const day = dateAt(segments, i);
    if (day === null) continue;
    const slug = segments.slice(i + 3).join("/");
    if (slug.split("-").length < DATED_SLUG_MIN_WORDS || slug.length < DATED_SLUG_MIN_CHARS) return null;
    return { post: `${host}|${segments.slice(0, i).join("/")}|${slug}`, day, locale };
  }
  return null;
}

/** True when two dated posts with equal `post` are one article re-dated for another locale. */
const isRelocalised = (a: DatedPost, b: DatedPost): boolean =>
  a.locale !== b.locale && Math.abs(a.day - b.day) <= DATED_SLUG_MAX_GAP_DAYS;

/**
 * Why: see this file's header.
 * What: Returns the plain identity key of `url`. A value that is not an http(s) URL gets
 * its trimmed lowercase text.
 * Test: `urlIdentityKey` cases in tests/unit/url-identity-516.test.ts.
 */
export function urlIdentityKey(url: string): string {
  return keyOf(url, parseIdentity(url));
}

function keyOf(url: string, identity: ParsedIdentity | null): string {
  if (identity === null) return `raw:${String(url).trim().toLowerCase()}`;
  const { host, segments, query } = identity;
  return `${host}/${segments.join("/")}${query ? `?${query}` : ""}`;
}

/** True when `a` and `b` name the same article under this file's two rules. */
export function sameArticle(a: string, b: string): boolean {
  return new UrlIdentityIndex([a]).has(b);
}

/**
 * Why: the rejected-URL memory, the stored article URLs and the run's own candidates
 * must be compared one way. Old memory holds raw URLs; those must still match.
 * What: A set of URLs with identity matching. `has` is true for an exact raw match or the
 * same article; `hasOnlyByIdentity` is true when the raw text does not match, which is the
 * count of hits the raw comparison missed.
 * Test: `UrlIdentityIndex` cases in tests/unit/url-identity-516.test.ts.
 */
export class UrlIdentityIndex {
  private readonly raw = new Set<string>();
  private readonly keys = new Set<string>();
  private readonly datedPosts = new Map<string, DatedPost[]>();

  constructor(urls: Iterable<string> = []) {
    for (const url of urls) this.add(url);
  }

  add(url: string): void {
    this.raw.add(url);
    const identity = parseIdentity(url);
    this.keys.add(keyOf(url, identity));
    const dated = identity && datedPostOf(identity);
    if (!dated) return;
    const sameSlug = this.datedPosts.get(dated.post);
    if (sameSlug) sameSlug.push(dated);
    else this.datedPosts.set(dated.post, [dated]);
  }

  get size(): number {
    return this.raw.size;
  }

  has(url: string): boolean {
    return this.raw.has(url) || this.matchesIdentity(url);
  }

  hasOnlyByIdentity(url: string): boolean {
    return !this.raw.has(url) && this.matchesIdentity(url);
  }

  private matchesIdentity(url: string): boolean {
    const identity = parseIdentity(url);
    if (this.keys.has(keyOf(url, identity))) return true;
    const dated = identity && datedPostOf(identity);
    return !!dated && (this.datedPosts.get(dated.post) ?? []).some((stored) => isRelocalised(stored, dated));
  }
}

/** True when the URL's first path segment is a locale prefix that {@link urlIdentityKey} ignores. */
function hasLocalePrefix(url: string): boolean {
  try {
    const first = new URL(url.trim()).pathname.split("/").filter((p) => p.length > 0);
    return first.length > 1 && isLocaleSegment(first[0]);
  } catch {
    return false;
  }
}

/**
 * Why: the 2026-12-20 run inserted a JetBrains post twice, the English page and its
 * zh-hans copy dated a day later.
 * What: Keeps one item per article. Among items naming the same article, one whose URL has
 * no locale prefix is kept before one that has, then the earlier in input order. `kept`
 * and `dropped` both keep input order.
 * Test: `dedupeByIdentity` cases in tests/unit/url-identity-516.test.ts.
 */
export function dedupeByIdentity<T extends { url: string }>(items: readonly T[]): { kept: T[]; dropped: T[] } {
  const seen = new UrlIdentityIndex();
  const keep = new Set<T>();
  const order = [...items].sort((a, b) => Number(hasLocalePrefix(a.url)) - Number(hasLocalePrefix(b.url)));
  for (const item of order) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    keep.add(item);
  }
  return { kept: items.filter((item) => keep.has(item)), dropped: items.filter((item) => !keep.has(item)) };
}
