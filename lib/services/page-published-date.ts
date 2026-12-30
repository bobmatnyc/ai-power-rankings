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

import { locales } from "@/i18n/config"; // #590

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

const MONTH_NAME =
  /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\b/i;
const NUMERIC_DATE = /(?<!\d)(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})(?!\d)/;
const FOUR_DIGIT_YEAR = /(?<!\d)\d{4}(?!\d)/g;
const TIME_OF_DAY = /\d{1,2}:\d{2}(?::\d{2})?/g;

/**
 * Why: #575 — the JavaScript date parser reads a partial or foreign-language date as January 1
 * ("2025", "ਅਪ੍ਰੈਲ 2025" and "१६ अप्रैल 2026" all parse), or a year-less one as 2001. A
 * localised openai.com page was refused at insert with the placeholder 2025-01-01 instead of
 * its real date.
 * What: True when `value` states a day, a month and a year: a numeric date (`2026-04-16`,
 * `16/04/2026`), or an English month name with a four-digit year and a one- or two-digit day.
 * Test: `tests/unit/page-date-placeholder-575.test.ts`.
 */
export function namesFullDate(value: string): boolean {
  if (NUMERIC_DATE.test(value)) return true;
  if (!MONTH_NAME.test(value) || value.match(FOUR_DIGIT_YEAR) === null) return false;
  const rest = value.replace(TIME_OF_DAY, " ").replace(FOUR_DIGIT_YEAR, " ");
  return /(?<!\d)\d{1,2}(?!\d)/.test(rest);
}

/**
 * Parses a page date value to an instant, or null. A date with no time of day
 * ("August 7, 2025") is read as UTC midnight so the result does not depend on
 * the host's time zone. #575: a value that does not state a full date is null.
 */
export function parsePageDate(raw: string): Date | null {
  const text = raw.trim();
  if (text === "") return null;
  if (!namesFullDate(text)) return null; // #575: no January 1 placeholder
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  if (ISO_DATE_ONLY.test(text) || /\d:\d/.test(text)) return parsed;
  return new Date(Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()));
}

/** #575: a value the date parser accepts that names no full date ("2025"); it parsed as January 1. */
function isPartialDate(raw: string): boolean {
  const text = raw.trim();
  return text !== "" && !namesFullDate(text) && !Number.isNaN(new Date(text).getTime());
}

/**
 * See this file's header. Returns null when the page names no usable date.
 * #575: a page whose only dates are partial ("2025", "ਅਪ੍ਰੈਲ 2025") returns PAGE_DATE_UNAVAILABLE,
 * like an unreadable page: the probe keeps and counts it, and insert refuses it as unverified.
 * It is never treated as dateless, so an in-window LLM date cannot pass it as fresh.
 */
export function extractPagePublishedDate(html: string): PageDateSignal {
  let partial = false;
  for (const pattern of STRUCTURED_PATTERNS) {
    const match = pattern.exec(html);
    const date = match ? parsePageDate(match[1]) : null;
    if (date) return { value: date.toISOString(), strength: "structured" };
    if (match && isPartialDate(match[1])) partial = true;
  }

  // #536: several `<time>` elements naming different days are site chrome or
  // related links, not the article's date; treat the page as dateless.
  const days = new Set<string>();
  let first: Date | null = null;
  for (const match of html.matchAll(TIME_ELEMENT)) {
    const date = parsePageDate(match[1]);
    if (!date) {
      if (isPartialDate(match[1])) partial = true;
      continue;
    }
    first ??= date;
    days.add(date.toISOString().slice(0, 10));
  }
  if (first && days.size === 1) return { value: first.toISOString(), strength: "time_element" };
  // #575: a partial page date with <time> elements on different days is still unreadable, not dateless.
  return partial ? PAGE_DATE_UNAVAILABLE : null;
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

const MONTH_WORD =
  "(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const TEXT_YMD = /(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g;
const TEXT_DMY = /(?<!\d)(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?!\d)/g;
const TEXT_MONTH_DAY_YEAR = new RegExp(`\\b${MONTH_WORD}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?!\\d)`, "gi");
const TEXT_DAY_MONTH_YEAR = new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?\\.?\\s+(?:of\\s+)?${MONTH_WORD}\\.?,?\\s+(\\d{4})(?!\\d)`, "gi");

const dayKey = (year: number | string, month: number | string, day: number | string) =>
  `${Number(year)}-${Number(month)}-${Number(day)}`;
const monthNumber = (word: string) => MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1;

/** #588: every calendar day `text` states in full, as `y-m-d` keys; D/M/Y and M/D/Y are both kept. */
function daysStatedIn(text: string): Set<string> {
  const days = new Set<string>();
  for (const [, y, m, d] of text.matchAll(TEXT_YMD)) days.add(dayKey(y, m, d));
  for (const [, a, b, y] of text.matchAll(TEXT_DMY)) days.add(dayKey(y, a, b)).add(dayKey(y, b, a));
  for (const [, month, d, y] of text.matchAll(TEXT_MONTH_DAY_YEAR)) days.add(dayKey(y, monthNumber(month), d));
  for (const [, d, month, y] of text.matchAll(TEXT_DAY_MONTH_YEAR)) days.add(dayKey(y, monthNumber(month), d));
  return days;
}

/**
 * Why: #588 — run f407d63f refused academy.claude.com/courses/claude-code-101 as stale with
 * `articleDate=2025-01-01`. The page states no date; the analysis prompt asks the LLM for
 * `YYYY-MM-DD`, and it filled the field with a placeholder full date the page never names.
 * What: True when `text` (the page text the LLM read) states the same calendar day as
 * `articleDate` — numerically (`2026-12-20`, `20/12/2026`) or with an English month name
 * (`December 20, 2026`, `20 Dec 2026`). A partial or unparseable `articleDate` is false.
 * Test: `tests/unit/placeholder-article-date-588.test.ts`.
 */
export function pageStatesDate(text: string, articleDate: string | null | undefined): boolean {
  const day = calendarDay(articleDate);
  return day !== null && daysStatedIn(text).has(dayKey(...day));
}

/** The `[year, month, day]` `articleDate` names, or null when it names no full date. */
function calendarDay(articleDate: string | null | undefined): [number, number, number] | null {
  if (!articleDate) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(articleDate.trim());
  if (iso) return [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  const parsed = parsePageDate(articleDate);
  return parsed && [parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, parsed.getUTCDate()];
}

/** The names `month` has next to a day number in every site locale, longest first, regex-safe. */
function monthNames(year: number, month: number, day: number): string[] {
  const date = new Date(Date.UTC(year, month - 1, day));
  const names = new Set<string>();
  for (const locale of locales) {
    for (const style of ["long", "short"] as const) {
      const parts = new Intl.DateTimeFormat(locale, { day: "numeric", month: style, timeZone: "UTC" }).formatToParts(date);
      const name = parts.find((part) => part.type === "month")?.value.replace(/\.$/, "");
      if (name && /^\p{L}+$/u.test(name)) names.add(name); // Japanese, Chinese and Korean months are numbers
    }
  }
  return [...names].sort((a, b) => b.length - a.length);
}

/**
 * Why: #590 — a manual ingest reads the date the page states in any site locale. Refusing the
 * full dates `pageStatesDate` does not read ("Dec 22,2026", "22 décembre 2026", "2026年12月22日")
 * would drop dates that were stored before. The automated path keeps `pageStatesDate` (#588).
 * What: True when `pageStatesDate` is, or when `text` states that day, month and year with a
 * month name of any site locale, or in the year-month-day form of Japanese, Chinese or Korean.
 * A date without a year is not a stated date. It does not say what the day is for: see
 * `pageStatesPublicationDate` in publication-byline.ts (#595).
 * Test: `tests/unit/manual-undated-ingest-590.test.ts`.
 */
export function pageStatesDateInAnyLocale(text: string, articleDate: string | null | undefined): boolean {
  if (pageStatesDate(text, articleDate)) return true;
  const day = calendarDay(articleDate);
  if (!day) return false;
  const [y, m, d] = day;
  const month = `(?:${monthNames(y, m, d).join("|")})`;
  const dayNumber = `(?<!\\d)0?${d}(?:st|nd|rd|th|er|º)?`;
  const gap = "[\\s.,/-]+(?:(?:of|de|del)\\s+)?";
  return [
    `${dayNumber}${gap}${month}${gap}${y}(?!\\d)`,
    `(?<!\\p{L})${month}[\\s.,/-]+${dayNumber}[\\s.,/-]+${y}(?!\\d)`,
    `(?<!\\d)${y}\\s*[年년]\\s*0?${m}\\s*[月월]\\s*0?${d}\\s*[日일]`,
  ].some((pattern) => new RegExp(pattern, "iu").test(text.normalize("NFC")));
}
