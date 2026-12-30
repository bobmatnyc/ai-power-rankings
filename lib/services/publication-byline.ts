/**
 * The publication date a page states in its own byline, for a manual ingest (#595).
 *
 * Why: a manual ingest took any day the page mentions as its publication date, so "models after
 * January 1, 2025" stored 2025-01-01. A label is not enough: in flattened text the headline "Study
 * Published January 1, 2025" and a reference read like a byline, so the page's blocks decide.
 * What: `htmlBlocks` and `textBlocks` split a page into text blocks. A date counts only when a
 * whole block is a byline ("Published March 3, 2025 · 5 min read") above the body text. Everything
 * else is no confirmed date, never a guess. The automated run does not use this file. Pure. A page
 * can be 10 MB of any text, so every scan here takes time linear in its input.
 * Test: `tests/unit/manual-event-date-595.test.ts`, `tests/unit/publication-byline-speed-595.test.ts`.
 */

import { locales } from "@/i18n/config";
import { PAGE_DATE_UNAVAILABLE, type PageDateSignal, pageStatesDateInAnyLocale } from "./page-published-date";

const BLOCK_TAGS =
  "address|article|aside|blockquote|body|cite|dd|div|dl|dt|figcaption|figure|footer|form|h[1-6]|header|hr|html|li|main|nav|noscript|ol|p|pre|section|table|tbody|td|template|th|thead|tr|ul";
/** Text inside these is a headline, a quote, a list entry (references, cards) or page furniture, not the byline. */
const SKIPPED_TAG = /^(?:aside|blockquote|cite|dl|figure|footer|h[1-6]|nav|noscript|ol|table|template|ul)$/;
const TAG_START = /<(\/?)([a-z][a-z0-9]*)\b/gi;
const BLOCK_TAG = new RegExp(`^(?:${BLOCK_TAGS})$`, "i");

/** `html` without its closed comments, in one scan; an unclosed `<!--` and what follows it stay as text. */
function withoutComments(html: string): string {
  let kept = "";
  let from = 0;
  for (;;) {
    const start = html.indexOf("<!--", from);
    const end = start === -1 ? -1 : html.indexOf("-->", start + 4);
    if (end === -1) return kept + html.slice(from);
    kept += html.slice(from, start);
    from = end + 3;
  }
}

/** The text blocks of `html`, in order, without headings, lists, quotes, tables and page furniture. */
export function htmlBlocks(html: string): string[] {
  const source = withoutComments(html);
  const blocks: string[] = [];
  let block = "";
  let skipped = 0;
  let from = 0;
  const addText = (to: number) => {
    if (skipped === 0) block += ` ${source.slice(from, to)}`;
  };
  const endBlock = () => {
    const text = block.replace(/&nbsp;/g, " ").replace(/&(?:middot|bull|ndash|mdash|#183|#8226|#8211|#8212);/g, "·");
    blocks.push(text.replace(/\s+/g, " ").trim());
    block = "";
  };
  const tags = new RegExp(TAG_START);
  for (let tag = tags.exec(source); tag; tag = tags.exec(source)) {
    const close = source.indexOf(">", tags.lastIndex);
    if (close === -1) break; // no tag can close any more
    const name = tag[2].toLowerCase();
    addText(tag.index);
    from = tags.lastIndex = close + 1;
    if (!BLOCK_TAG.test(name)) continue;
    endBlock();
    // An unclosed skipped tag leaves the rest skipped: no byline is found, so no date is confirmed.
    if (SKIPPED_TAG.test(name)) skipped = Math.max(0, skipped + (tag[1] ? -1 : 1));
  }
  addText(source.length);
  endBlock();
  return blocks.filter((text) => text !== "");
}

/** The paragraphs of plain or markdown text, in order, without headings, list entries, quotes and tables. */
export function textBlocks(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/^[^\S\n\u2028\u2029]*#{1,6}\s.*$/gm, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "" && !/^(?:[-+>|]|\*\s|\d+[.)]\s|\[)/.test(paragraph))
    .map((paragraph) => paragraph.replace(/[*_]+/g, "").replace(/\s+/g, " ").trim());
}

// The words that introduce a page's own publication date, in every site locale.
const PUBLICATION_LABELS = [
  "Published", "First published", "Date published", "Publication date", "Publish date", "Posted", "Date posted",
  "Veröffentlicht", "Veröffentlichungsdatum", "Publiziert",
  "Publié", "Publiée", "Date de publication", "Mis en ligne",
  "Pubblicato", "Pubblicata", "Data di pubblicazione",
  "Publicado", "Publicada", "Fecha de publicación",
  "Опубліковано", "Дата публікації",
  "Objavljeno", "Datum objave",
  "公開日", "投稿日", "掲載日", "게시일", "발행일", "发布于", "发布时间", "发布日期", "发表于",
];
const NAME = "\\p{Lu}[\\p{L}'’-]*\\.?(?:\\s+\\p{Lu}[\\p{L}'’-]*\\.?){0,3}";
/** A byline block opens with the label, or with "By <name>" and then the label. Case-sensitive.
 *  `(?!--)`: a run of hyphens after the name is split in one place only, not tried at each hyphen. */
const BYLINE_START = new RegExp(
  `^(?:(?:By|BY)\\s+${NAME}(?!--)[\\s,|·•–—-]+)??(?:${PUBLICATION_LABELS.flatMap((label) => [label, label.toUpperCase()]).join("|")})(?!\\p{L})`,
  "u"
);
const WEEKDAYS = locales
  .flatMap((locale) =>
    (["long", "short"] as const).flatMap((weekday) =>
      [1, 2, 3, 4, 5, 6, 7].map((day) =>
        new Intl.DateTimeFormat(locale, { weekday, timeZone: "UTC" }).format(Date.UTC(2024, 0, day)).replace(/\.$/, "")
      )
    )
  )
  .sort((a, b) => b.length - a.length)
  .join("|");
const ORDINAL = "(?:st|nd|rd|th|er|º)?";
const DATE_GAP = "[\\s.,/-]+(?:(?:of|de|del)\\s+)?";
/** What follows a label: an optional "by <name>", separators, a preposition, a weekday, then a full date (group 1).
 *  The name takes a whole run of hyphens or none, so the separators do not retry each split. */
const LABELLED_DATE = new RegExp(
  "^(?:\\s+by(?:\\s+[^\\s\\d,;:|]+){1,4}?(?![·•–—-]))?[\\s:：|·•–—-]*(?:(?:on|am|le|il|el)\\s+)?" +
    `(?:(?:${WEEKDAYS})[.,]*\\s+)?(` +
    [
      "\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}(?!\\d)",
      "\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{4}(?!\\d)",
      "\\d{4}\\s*[年년]\\s*\\d{1,2}\\s*[月월]\\s*\\d{1,2}\\s*[日일]",
      `\\d{1,2}${ORDINAL}${DATE_GAP}\\p{L}+${DATE_GAP}\\d{4}(?!\\d)`,
      `\\p{L}+[\\s.,/-]+\\d{1,2}${ORDINAL}[\\s.,/-]+\\d{4}(?!\\d)`,
    ].join("|") +
    ")",
  "iu"
);
// A closed list: "in Nature" cites a journal, "in News" files the page under a section.
const SECTION =
  "(?:News|Blog|Announcements?|Company|Engineering|Products?|Updates?|Tutorials?|Guides?|Technology|Tech|AI|Opinion|Insights|Press)";
const sticky = (pattern: string) => new RegExp(pattern, "yu");
const CLOCK_WORD = "(?:(?:at|um|à|alle|a las|о|u)\\s+)?";
const AM_PM = "\\s*[AaPp]\\.?[Mm]\\.?";
const ZONE = "\\s*(?:Uhr|[A-Z]{2,4})(?!\\p{L})";
/**
 * Everything a byline may hold after its date; any other word makes the block a sentence, headline or
 * reference. Optional parts are entries of their own, so each entry has one end at a given position.
 */
const BYLINE_ITEMS = [
  "(?:р|г)(?!\\p{L})", // Ukrainian "2025 р."
  ...["{1}", "{2}"].flatMap((times) =>
    ["", AM_PM, ZONE, AM_PM + ZONE].map((end) => `${CLOCK_WORD}\\d{1,2}(?:[:.h]\\d{2})${times}${end}`)
  ),
  `(?:at\\s+)?\\d{1,2}${AM_PM}`,
  `(?:at\\s+)?\\d{1,2}${AM_PM}\\s*[A-Z]{2,4}(?!\\p{L})`,
  `(?:in\\s+)?${SECTION}(?!\\p{L})`,
  "\\d+[\\s-]*min(?:ute)?s?(?:\\s+read)?(?!\\p{L})",
  "(?:[Ll]ast\\s+)?(?:[Uu]pdated|UPDATED|[Aa]ktualisiert|[Mm]is à jour|[Aa]ggiornato|[Aa]ctualizado|[Оо]новлено|[Aa]žurirano)[^.!?\\d]{0,20}\\d[^!?]{0,16}$",
].map(sticky);
const AUTHOR = sticky(`((?:by|von|par|di|da|por|від|od)\\s+)${NAME}`);
const ITEM_SEPARATOR = /[\s,.|·•–—()-]/;
const CLOSING = /[\s.)]/;

/**
 * Why: #595 — one regex over all items backtracked without end on a block with many times of day.
 * What: True when `text`, what a block holds after its date, is only byline items and separators. It
 * walks forward once and marks where an item can end, so no position is tried twice.
 * Test: `tests/unit/publication-byline-speed-595.test.ts`.
 */
export function isBylineEnd(text: string): boolean {
  let closing = text.length; // from here on only spaces, dots and brackets
  while (closing > 0 && CLOSING.test(text[closing - 1])) closing--;
  const itemEnds = new Set([0]);
  const afterSeparator = new Set<number>();
  for (let at = 0; at <= text.length; at++) {
    if (itemEnds.has(at)) {
      if (at >= closing) return true;
    } else if (!afterSeparator.has(at)) continue;
    if (at < text.length && ITEM_SEPARATOR.test(text[at])) afterSeparator.add(at + 1);
    for (const item of BYLINE_ITEMS) {
      item.lastIndex = at;
      if (item.test(text)) itemEnds.add(item.lastIndex);
    }
    AUTHOR.lastIndex = at;
    const author = AUTHOR.exec(text);
    // A name can stop at any of its letters: "by Jane Doe Updated March 3" names Jane Doe.
    if (author) for (let end = at + author[1].length + 1; end <= AUTHOR.lastIndex; end++) itemEnds.add(end);
  }
  return false;
}

/** A block this long is body text; a "Published …" block below it is a reference or a related card. */
const BODY_TEXT_CHARS = 200;

/** The different dates the byline blocks above the body text state, verbatim. */
function bylineDates(blocks: readonly string[]): string[] {
  const body = blocks.findIndex((block) => block.length >= BODY_TEXT_CHARS);
  const dates = (body === -1 ? blocks : blocks.slice(0, body)).flatMap((block) => {
    const text = block.normalize("NFC");
    const start = BYLINE_START.exec(text);
    const rest = start ? text.slice(start[0].length) : "";
    const date = LABELLED_DATE.exec(rest);
    return date && isBylineEnd(rest.slice(date[0].length)) ? [date[1]] : [];
  });
  return [...new Set(dates)];
}

/** True for a numeric date such as "02/03/2025", whose day and month can be read either way. */
function readsTwoWays(date: string): boolean {
  const numeric = /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{4}$/.exec(date);
  if (!numeric) return false;
  const [first, second] = [Number(numeric[1]), Number(numeric[2])];
  return first <= 12 && second <= 12 && first !== second;
}

/**
 * Why: see this file's header.
 * What: True when the page has a byline and every byline names the day of `date`. No blocks, an
 * unlabelled day, bylines that disagree and a day/month order that reads two ways are all false.
 * Test: `tests/unit/manual-event-date-595.test.ts`.
 */
export function pageStatesPublicationDate(blocks: readonly string[], date: string | null | undefined): boolean {
  const dates = bylineDates(blocks);
  return dates.length > 0 && dates.every((stated) => !readsTwoWays(stated) && pageStatesDateInAnyLocale(stated, date));
}

/**
 * Why: a page's only `<time>` element can be an event's day, not the article's.
 * What: The page date a manual ingest may store. A `time_element` date becomes `structured` when the
 * page's byline states that day, else null. Every other signal is unchanged.
 * Test: `tests/unit/manual-event-date-595.test.ts`.
 */
export function manualPageDate(blocks: readonly string[], pageDate: PageDateSignal): PageDateSignal {
  if (pageDate === null || pageDate === PAGE_DATE_UNAVAILABLE || pageDate.strength !== "time_element") return pageDate;
  return pageStatesPublicationDate(blocks, pageDate.value) ? { ...pageDate, strength: "structured" } : null;
}
