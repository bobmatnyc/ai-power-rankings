/**
 * Publication date read out of a fetched article page.
 *
 * Why: #536 — the 2026-12-09 run inserted three 2025 OpenAI posts dated
 * 2026-12-02, the search provider's date. Those pages state their real date
 * in an embedded data object (`"publicationDateText":"August 7, 2025"`) and
 * also carry unrelated `<time dateTime="2026-12-02">` elements, which is the
 * likely origin of the provider's date. A search date must be checked against
 * the page, and a stray `<time>` element must not outrank the page's own
 * publication-date field.
 * What: `extractPagePublishedDate` returns the page's date and its strength.
 * `structured` comes from a named publication-date field (meta
 * article:published_time, itemprop/JSON-LD datePublished, publicationDateText).
 * `time_element` comes from `<time datetime>` and is returned only when every
 * such element on the page names the same day. Pure; never throws.
 * Test: `tests/unit/search-date-verification-536.test.ts`.
 */

export type PageDateStrength = "structured" | "time_element";

export interface PagePublishedDate {
  /** ISO-8601 instant. */
  value: string;
  strength: PageDateStrength;
}

/** #536: the page could not be read, so its date is unknown; distinct from a page that names none (null). */
export const PAGE_DATE_UNAVAILABLE = "unavailable" as const;

/** #536: what the insert path knows about the page's own date. */
export type PageDateSignal = PagePublishedDate | null | typeof PAGE_DATE_UNAVAILABLE;

// Named publication-date fields, strongest first. Each captures the raw value.
const STRUCTURED_PATTERNS: readonly RegExp[] = [
  /<meta[^>]+(?:property|name)=["'](?:article:published_time|og:article:published_time)["'][^>]*content=["']([^"']+)["']/i,
  /<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:article:published_time|og:article:published_time)["']/i,
  /<[^>]+itemprop=["']datePublished["'][^>]*(?:content|datetime)=["']([^"']+)["']/i,
  // JSON fields; `\\?` also matches the backslash-escaped form inside a Next.js RSC payload.
  /\\?"datePublished\\?"\s*:\s*\\?"([^"\\]+)\\?"/i,
  /\\?"publicationDateText\\?"\s*:\s*\\?"([^"\\]+)\\?"/i,
];

const TIME_ELEMENT = /<time[^>]*\bdatetime=["']([^"']+)["']/gi;
const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses a page date value to an instant, or null. A date with no time of day
 * ("August 7, 2025") is read as UTC midnight so the result does not depend on
 * the host's time zone.
 */
export function parsePageDate(raw: string): Date | null {
  const text = raw.trim();
  if (text === "") return null;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  if (ISO_DATE_ONLY.test(text) || /\d:\d/.test(text)) return parsed;
  return new Date(Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()));
}

/** See this file's header. Returns null when the page names no usable date. */
export function extractPagePublishedDate(html: string): PagePublishedDate | null {
  for (const pattern of STRUCTURED_PATTERNS) {
    const match = pattern.exec(html);
    const date = match ? parsePageDate(match[1]) : null;
    if (date) return { value: date.toISOString(), strength: "structured" };
  }

  // #536: several `<time>` elements naming different days are site chrome or
  // related links, not the article's date; treat the page as dateless.
  const days = new Set<string>();
  let first: Date | null = null;
  for (const match of html.matchAll(TIME_ELEMENT)) {
    const date = parsePageDate(match[1]);
    if (!date) continue;
    first ??= date;
    days.add(date.toISOString().slice(0, 10));
  }
  if (first && days.size === 1) return { value: first.toISOString(), strength: "time_element" };
  return null;
}

const MS_PER_DAY = 86_400_000;
/** Mirrors FUTURE_SKEW_MS in published-date-resolver.ts: a later date is a bad extraction, not a date. */
const FUTURE_SKEW_MS = MS_PER_DAY;

/**
 * Why: #516 — five stale openai.com pages passed the quality LLM on 2026-12-19 and were refused
 * only at insert, after the analysis call, because the page date was read only there.
 * What: The ISO page date when the page states a `structured` date that is in the past and
 * older than `windowDays`, else null. Only a structured date: at insert it outranks the LLM's
 * date, so refusing on it here decides what insert would decide. A `<time>` element date, an
 * unreadable page (PAGE_DATE_UNAVAILABLE), no date and a future date all return null, and the
 * candidate goes on as before.
 * Test: `tests/unit/page-date-gate-516.test.ts`.
 */
export function stalePageDate(signal: PageDateSignal, nowMs: number, windowDays: number): string | null {
  if (signal === null || signal === PAGE_DATE_UNAVAILABLE || signal.strength !== "structured") return null;
  const ms = new Date(signal.value).getTime();
  if (Number.isNaN(ms)) return null;
  const ageMs = nowMs - ms;
  if (ageMs < -FUTURE_SKEW_MS) return null;
  return ageMs > windowDays * MS_PER_DAY ? signal.value : null;
}
