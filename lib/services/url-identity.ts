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
 * What: `urlIdentityKeys` maps a URL to keys; two URLs are the same article when
 * their key lists share a key. The first key ignores scheme, `www.`, userinfo,
 * fragment, trailing slash, letter case, tracking and referral parameters and a
 * leading locale path segment. A query parameter that is not a tracking
 * parameter (`?id=`, `?p=`) stays in the key. Further keys cover the same post
 * re-dated and re-localised: host, path prefix and a long dated slug, within
 * DATED_SLUG_MAX_GAP_DAYS of each other (see below). `UrlIdentityIndex` is the
 * set built on those keys. `stripUserinfo` is the only function that returns a
 * URL: the stored `source_url` keeps its own case, locale and path.
 * Test: `tests/unit/url-identity-516.test.ts`.
 */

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
 * article only when their dates are at most this many days apart.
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
  const host = parsed.host.toLowerCase().replace(/^www\./, "");
  let segments = parsed.pathname
    .toLowerCase()
    .split("/")
    .filter((s) => s.length > 0);
  // A locale prefix is dropped only when a path remains after it.
  if (segments.length > 1 && isLocaleSegment(segments[0])) segments = segments.slice(1);
  const kept = [...parsed.searchParams.entries()]
    .filter(([name]) => !isTrackingParam(name.toLowerCase()))
    .map(([name, value]) => `${name.toLowerCase()}=${value.toLowerCase()}`)
    .sort();
  return { host, segments, query: kept.join("&") };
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

/** Keys for a long slug under a dated path, one per day within the allowed gap; empty when the path has none. */
function datedSlugKeys({ host, segments }: ParsedIdentity): string[] {
  for (let i = 0; i + 3 < segments.length; i++) {
    const day = dateAt(segments, i);
    if (day === null) continue;
    const slug = segments.slice(i + 3).join("/");
    if (slug.split("-").length < DATED_SLUG_MIN_WORDS || slug.length < DATED_SLUG_MIN_CHARS) return [];
    const prefix = segments.slice(0, i).join("/");
    const keys: string[] = [];
    // Dates within DATED_SLUG_MAX_GAP_DAYS share at least one bucket: each URL claims day-1..day+1.
    for (let delta = -1; delta <= 1; delta++) keys.push(`slug:${host}|${prefix}|${slug}|${day + delta}`);
    return keys;
  }
  return [];
}

/**
 * Why: see this file's header.
 * What: Returns the identity keys of `url`, the first being the plain key. A value that
 * is not an http(s) URL gets one key, its trimmed lowercase text.
 * Test: `urlIdentityKeys` cases in tests/unit/url-identity-516.test.ts.
 */
export function urlIdentityKeys(url: string): string[] {
  const identity = parseIdentity(url);
  if (identity === null) return [`raw:${String(url).trim().toLowerCase()}`];
  const { host, segments, query } = identity;
  return [`${host}/${segments.join("/")}${query ? `?${query}` : ""}`, ...datedSlugKeys(identity)];
}

/** True when `a` and `b` name the same article under {@link urlIdentityKeys}. */
export function sameArticle(a: string, b: string): boolean {
  const keys = new Set(urlIdentityKeys(a));
  return urlIdentityKeys(b).some((key) => keys.has(key));
}

/**
 * Why: the rejected-URL memory, the stored article URLs and the run's own candidates
 * must be compared one way. Old memory holds raw URLs; those must still match.
 * What: A set of URLs with identity matching. `has` is true for an exact raw match or a
 * shared key; `hasOnlyByIdentity` is true when only the shared key matches, which is the
 * count of hits the raw comparison missed.
 * Test: `UrlIdentityIndex` cases in tests/unit/url-identity-516.test.ts.
 */
export class UrlIdentityIndex {
  private readonly raw = new Set<string>();
  private readonly keys = new Set<string>();

  constructor(urls: Iterable<string> = []) {
    for (const url of urls) this.add(url);
  }

  add(url: string): void {
    this.raw.add(url);
    for (const key of urlIdentityKeys(url)) this.keys.add(key);
  }

  get size(): number {
    return this.raw.size;
  }

  has(url: string): boolean {
    return this.raw.has(url) || urlIdentityKeys(url).some((key) => this.keys.has(key));
  }

  hasOnlyByIdentity(url: string): boolean {
    return !this.raw.has(url) && urlIdentityKeys(url).some((key) => this.keys.has(key));
  }
}

/** True when the URL's first path segment is a locale prefix that {@link urlIdentityKeys} ignores. */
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
