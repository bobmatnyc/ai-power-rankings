/**
 * RSS 2.0 parser for the vendor feed discovery stage (#516).
 *
 * Why: feed bodies are untrusted text, and a feed URL can start answering 200 with an HTML page.
 * What: `parseRss` reads `rss > channel > item` with saxes, a strict streaming parser that resolves
 * only the five XML entities and character references. Any DOCTYPE is refused, so a document can
 * declare no entity, and an HTML page is named as such. Anything that is not well-formed RSS throws
 * FeedFormatError; nothing is recovered from a broken document. `cleanFeedText` turns an HTML
 * field into bounded plain text.
 * Test: `tests/unit/feed-discovery-516.test.ts`.
 */

import { SaxesParser } from "saxes";
import { cutWithoutLoneSurrogate } from "./surrogate-safe-cut";

/** `not_a_feed`: a DOCTYPE, or a root element other than `<rss>`. `malformed_xml`: not well-formed. */
export class FeedFormatError extends Error {
  constructor(readonly status: "not_a_feed" | "malformed_xml") {
    super(status);
    this.name = "FeedFormatError";
  }
}

const ITEM_FIELDS = ["title", "link", "pubDate", "description"] as const;
type ItemField = (typeof ITEM_FIELDS)[number];
/** The raw text of one `<item>`; a missing element is absent. */
export type RssItem = Partial<Record<ItemField, string>>;

const isItemField = (name: string): name is ItemField => (ITEM_FIELDS as readonly string[]).includes(name);

export function parseRss(xml: string): RssItem[] {
  const items: RssItem[] = [];
  const path: string[] = [];
  let item: RssItem = {};
  let text = "";
  const parser = new SaxesParser();
  parser.on("doctype", () => {
    throw new FeedFormatError("not_a_feed");
  });
  parser.on("error", () => {
    throw new FeedFormatError("malformed_xml");
  });
  parser.on("opentag", ({ name }) => {
    if (path.length === 0 && name !== "rss") throw new FeedFormatError("not_a_feed");
    path.push(name);
    text = "";
    // #516: depth first. Joining the path on every tag made a deeply nested body quadratic.
    if (path.length === 3 && path[1] === "channel" && name === "item") item = {};
  });
  const addText = (part: string): void => {
    text += part;
  };
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.on("closetag", ({ name }) => {
    // Depth 4 under `item` only: `channel > image` has a title and a link of its own.
    if (path.length === 4 && path[2] === "item" && isItemField(name)) item[name] ??= text;
    path.pop();
    text = "";
    if (name === "item" && path.length === 2) items.push(item);
  });
  parser.write(xml).close();
  return items;
}

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

function decodeEntity(match: string, body: string): string {
  if (!body.startsWith("#")) return NAMED_ENTITIES.get(body.toLowerCase()) ?? match;
  const code = /^#x/i.test(body) ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
  const isCharacter = code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return isCharacter ? String.fromCodePoint(code) : " ";
}

/** Input bound: an HTML field can carry a whole article, and only `maxChars` of text are kept. */
const MAX_RAW_CHARS = 20_000;

/**
 * Plain text of an HTML field: entities decoded once, tags and any leftover angle bracket removed,
 * control characters and whitespace runs collapsed to one space, at most `maxChars` long.
 */
export function cleanFeedText(html: string | undefined, maxChars: number): string {
  const text = (html ?? "")
    .slice(0, MAX_RAW_CHARS)
    .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, decodeEntity)
    .replace(/<[a-z!/?][^<>]*>/gi, " ")
    .replace(/[<>]/g, " ")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  return cutWithoutLoneSurrogate(text, maxChars);
}
