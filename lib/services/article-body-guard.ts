/**
 * Why: #477 — a scrape whose body was a cookie banner reached the LLM, which
 * wrote "(article body unavailable)" into a title, and the row was inserted as
 * an active article. Extraction must refuse such a body before analysis.
 * What: `assertArticleBody` throws `ArticleBodyRejectedError` for an empty,
 * too-short, or consent/boilerplate-only body, including a consent wall whose
 * cookie table carries no marker word (#521); otherwise it returns.
 * Test: `tests/unit/article-body-guard-477.test.ts`,
 * `tests/unit/degraded-article-guard-521.test.ts`.
 */

export type ArticleBodyRejectionReason = "empty_body" | "body_too_short" | "boilerplate_body";

/** A typed refusal: the extracted body is not an article. */
export class ArticleBodyRejectedError extends Error {
  readonly reason: ArticleBodyRejectionReason;

  constructor(reason: ArticleBodyRejectionReason, detail: string) {
    super(`article_body_rejected: ${reason} (${detail})`);
    this.name = "ArticleBodyRejectedError";
    this.reason = reason;
  }
}

// #477: 100 chars is the threshold the pipeline already uses for "sufficient
// content" (Jina success in ContentExtractor.extractFromUrl, the candidate
// content check in automated-ingestion). It rejects empty and stub bodies while
// any real news piece, however short, clears it.
export const MIN_ARTICLE_BODY_CHARS = 100;

// #477: consent/boilerplate markers. A sentence carrying one is discarded; the
// body is rejected only when what remains is below MIN_ARTICLE_BODY_CHARS, so a
// real article that mentions cookies or privacy once still passes.
const BOILERPLATE_MARKER =
  /\b(cookies?|consent|privacy (policy|preferences|settings|choices)|accept all|reject all|manage (preferences|settings)|tracking technologies|enable javascript|subscribe to (read|continue)|sign in to (read|continue))\b/i;

// #521: cookie-table rows carry no marker word. A row is a retention period
// ("1 year 1 month 4 days", "session") or a vendor attribution ("Used by
// Cloudflare to ...", "Microsoft Clarity sets this to ...").
const DURATION = String.raw`\d+\s*(?:years?|yrs?|months?|weeks?|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)`;
const DURATION_ONLY = new RegExp(String.raw`^(?:session|persistent|never|past|${DURATION}(?:\s+${DURATION})*)$`, "i");
const VENDOR_ATTRIBUTION =
  /\b(?:[Uu]sed|[Ss]et|[Pp]laced|[Ss]tored|[Ii]nstalled|[Dd]eployed|[Ss]erved) by (?:the )?[A-Z]|\b[A-Z][\w.]*(?: [A-Z][\w.]*)* sets this\b/;

// #521: a CookieYes-style field row ("Duration 1 hour", "Provider Cloudflare")
// carries its label inline, so the value tests above never see it alone. The
// value must be short (<= 60 chars) and not end a sentence, so prose that opens
// with "Vendor" or "Provider" never matches. Counted toward a consent wall only.
const COOKIE_FIELD_LABEL =
  /^(?:duration|expiry|expiration|expires|retention(?: period)?|lifespan|description|purpose|provider|vendor)\b\s*[:\-–]?\s+(\S.{0,59})$/i;
// #521: the same labels with any value ("Description Stores and counts page
// views."). On a page with a consent marker such a line is not article prose.
const COOKIE_FIELD_LABEL_LED =
  /^(?:duration|expiry|expiration|expires|retention(?: period)?|lifespan|description|purpose|provider|vendor)\b\s*[:\-–]?\s+\S/i;

// #521: a page with a consent marker and at least this many cookie-table rows,
// and no more prose sentences than rows, is a consent wall, not an article.
export const COOKIE_TABLE_MIN_ROWS = 5;

/** #521: a unit is a sentence or a line, with markdown list/heading/table chrome removed. */
function stripChrome(unit: string): string {
  return unit.replace(/^[\s#>*•|-]+/, "").replace(/[\s|]+$/, "").trim();
}

function isCookieTableRow(unit: string): boolean {
  const text = stripChrome(unit);
  if (DURATION_ONLY.test(text) || VENDOR_ATTRIBUTION.test(text)) return true;
  // A markdown table row ("| _ga | 1 year | ... |") with a retention-period cell.
  const cells = unit.split("|").map((cell) => cell.trim());
  return cells.length >= 3 && cells.some((cell) => DURATION_ONLY.test(cell));
}

/** #521: a labelled cookie-field row with a short, non-sentence value. */
function isLabelledFieldRow(unit: string): boolean {
  const value = COOKIE_FIELD_LABEL.exec(stripChrome(unit))?.[1];
  return value !== undefined && !/[.!?]["'”’)\]]*$/.test(value);
}

/** #521: a prose sentence has at least four words or ends in terminal punctuation. */
function isProse(unit: string): boolean {
  const text = stripChrome(unit);
  return text.split(/\s+/).length >= 4 || /[.!?]["'”’)\]]*$/.test(text);
}

/** Throws `ArticleBodyRejectedError` when `content` is not an article body. */
export function assertArticleBody(content: string | null | undefined): void {
  const raw = content ?? "";
  const body = raw.replace(/\s+/g, " ").trim();
  if (body.length === 0) {
    throw new ArticleBodyRejectedError("empty_body", "0 chars");
  }
  if (body.length < MIN_ARTICLE_BODY_CHARS) {
    throw new ArticleBodyRejectedError("body_too_short", `${body.length}<${MIN_ARTICLE_BODY_CHARS} chars`);
  }
  const units = raw
    // #477: split on newlines too, so a Jina markdown heading or list item
    // without terminal punctuation is judged alone, not merged into a block.
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((unit) => unit.trim() !== "");
  let markerUnits = 0;
  let tableRows = 0;
  let proseUnits = 0;
  let labelledRows = 0; // #521: kept in `kept`; counted only toward a consent wall
  let labelLedProse = 0; // #521: label-led prose lines, kept in `kept`
  const kept: string[] = [];
  for (const unit of units) {
    if (BOILERPLATE_MARKER.test(unit)) markerUnits++;
    else if (isCookieTableRow(unit)) tableRows++;
    else {
      kept.push(unit);
      if (isLabelledFieldRow(unit)) labelledRows++;
      else if (isProse(unit)) {
        proseUnits++;
        if (COOKIE_FIELD_LABEL_LED.test(stripChrome(unit))) labelLedProse++;
      }
    }
  }
  const substantive = kept.join(" ").replace(/\s+/g, " ").trim();
  if (substantive.length < MIN_ARTICLE_BODY_CHARS) {
    throw new ArticleBodyRejectedError(
      "boilerplate_body",
      `${substantive.length}<${MIN_ARTICLE_BODY_CHARS} chars outside consent/boilerplate text`
    );
  }
  // #521: a consent wall's cookie table can exceed 100 chars with no marker word.
  // #521: labelled field rows join the row count here only, behind the marker gate.
  const wallRows = tableRows + labelledRows;
  // #521: behind the marker gate only, a label-led line is a cookie field, not prose.
  const wallProse = markerUnits > 0 ? proseUnits - labelLedProse : proseUnits;
  if (markerUnits > 0 && wallRows >= COOKIE_TABLE_MIN_ROWS && wallRows >= wallProse) {
    throw new ArticleBodyRejectedError(
      "boilerplate_body",
      `consent wall: ${wallRows} cookie-table rows, ${wallProse} prose sentences`
    );
  }
}
