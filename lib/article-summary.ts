/**
 * The article summary contract: one paragraph of 80-120 words (#179).
 *
 * Why: The ingestion prompt asked for a 400-500 word summary with a bulleted
 * outline, so summaries came back as long multi-section text and the news page
 * used all of it as its meta description. #179 makes the summary one short
 * paragraph and caps the description derived from it.
 * What: `SUMMARY_PROMPT_RULE` is the one statement of the rule; every prompt
 * site in `AIAnalyzer.analyzeContent` interpolates it. `countWords` measures a
 * summary. `validateSummary` (#180) checks one against the rule — word range,
 * single paragraph, sentence end — and `SummaryRejectedError` carries the
 * failed checks out of the analyzer once the one retry has also failed.
 * `toMetaDescription` cuts text to `META_DESCRIPTION_MAX_CHARS` on a word
 * boundary. `findDegradedOutput` (#521) flags a title or summary that says the
 * article body was unavailable, inferred from the URL, or a consent dialog, or
 * (#575) that the page held only navigation, newsletter prompts or teasers.
 * Test: `tests/unit/article-summary-179.test.ts`,
 * `tests/unit/article-summary-validator-180.test.ts`,
 * `tests/unit/degraded-article-guard-521.test.ts`.
 */

export const SUMMARY_WORD_MIN = 80;
export const SUMMARY_WORD_MAX = 120;

/** The summary rule, worded to finish the phrase "The summary must be ...". */
export const SUMMARY_PROMPT_RULE =
  `ONE paragraph of ${SUMMARY_WORD_MIN}-${SUMMARY_WORD_MAX} words of plain prose, ` +
  "with no bullet points, numbered lists, headings, markdown or line breaks";

/** #180: wait before the single regeneration of a rejected summary. */
export const SUMMARY_RETRY_BACKOFF_MS = 2000;

/** Longest meta description, in characters (code points), the news page emits. */
export const META_DESCRIPTION_MAX_CHARS = 160;

/** Number of whitespace-separated words in `text`; 0 for blank text. */
export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}

/**
 * `text` with whitespace collapsed, cut to at most `max` code points.
 *
 * A cut ends on the last word boundary that fits and gains a trailing "…"
 * (counted in `max`). A single word longer than `max` is cut mid-word, since
 * there is no boundary to cut on.
 */
export function toMetaDescription(text: string, max = META_DESCRIPTION_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat); // code points, so a cut never halves a surrogate pair
  if (chars.length <= max) return flat;

  const head = chars.slice(0, max - 1).join("");
  // The next character being a space means `head` already ends on a whole word.
  const space = chars[max - 1] === " " ? head.length : head.lastIndexOf(" ");
  const cut = space > 0 ? head.slice(0, space) : head;
  return `${cut.replace(/[\s,;:.\-–—]+$/, "")}…`;
}

/** A line starting with a list marker: "- ", "* ", "• " or "1." / "1)" (one or two digits). */
const LIST_MARKER = /^\s*(?:[-*•▪◦]|\d{1,2}[.)])\s/m;

/** A sentence end ("." "!" "?"), optionally followed by closing quotes or brackets. */
const SENTENCE_END = /[.!?]["'”’)\]]*$/;

/**
 * #180: the checks `summary` fails; an empty array means it is valid.
 *
 * Each entry is a short code that goes into the recorded rejection reason:
 * `not_single_paragraph` (a line break or a list marker), `word_count_below_min
 * (N<80)`, `word_count_above_max (N>120)`, `no_sentence_end`. Entries come in
 * that fixed order. Surrounding whitespace is ignored.
 */
export function validateSummary(summary: string): string[] {
  const text = summary.trim();
  const failures: string[] = [];

  if (/[\r\n]/.test(text) || LIST_MARKER.test(text)) failures.push("not_single_paragraph");

  const words = countWords(text);
  if (words < SUMMARY_WORD_MIN) failures.push(`word_count_below_min (${words}<${SUMMARY_WORD_MIN})`);
  if (words > SUMMARY_WORD_MAX) failures.push(`word_count_above_max (${words}>${SUMMARY_WORD_MAX})`);

  if (!SENTENCE_END.test(text)) failures.push("no_sentence_end");
  return failures;
}

// #521: the subject of a "body was not available" statement. Bare "body" or
// "content" is excluded: "the standards body was not available for comment".
const BODY_SUBJECT =
  String.raw`(?:article(?:'s)? (?:body|text|content|copy)|(?:article |story )?body copy|full (?:text|article)|source (?:article|text)|original article|page content|extracted (?:text|content|page)|(?:supplied|provided) (?:text|content|page))`;
const CONSENT_UI = String.raw`(?:cookie|consent)[- ](?:consent |preferences? )?(?:banner|dialog|dialogue|notice|wall|pop-?up|panel|prompt)`;

/**
 * #521: statements an analyzer writes when it saw no article body. Exported so
 * the live-site check's mirror (scripts/lib/live-site-checks.mjs) is tested for drift.
 */
export const DEGRADED_OUTPUT_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "body_unavailable",
    new RegExp(
      String.raw`\b${BODY_SUBJECT}\b[^.;:]{0,40}?\b(?:not (?:been )?(?:captured|available|accessible|provided|supplied|retrieved|extracted|included|loaded)|unavailable|inaccessible|missing|could not be (?:captured|retrieved|accessed|extracted|loaded))\b`,
      "i"
    ),
  ],
  // #521: "No article text was available", "unable to retrieve the article
  // content", "the article body was empty", and a title's "(Body Not Captured)".
  // Like body_unavailable, it also rejects a summary that only reports such a
  // statement (e.g. a publisher's notice); a false reject drops one candidate.
  [
    "body_not_retrieved",
    new RegExp(
      String.raw`\bno ${BODY_SUBJECT}\b[^.;:]{0,30}?\b(?:available|provided|supplied|captured|retrieved|extracted|accessible|returned|included)\b` +
        String.raw`|\bno (?:article |story )?body (?:copy|text)\b` +
        String.raw`|\b(?:unable|failed|could not|couldn't|cannot|can't) (?:to )?(?:access|retrieve|extract|capture|load|read|fetch|obtain)\b[^.;:]{0,15}?\b${BODY_SUBJECT}\b` +
        String.raw`|\b${BODY_SUBJECT}\b[^.;:]{0,20}?\b(?:is|was|were|appears|came back) (?:empty|blank)\b` +
        String.raw`|\(\s*(?:body|text|content) (?:not (?:captured|available|supplied|retrieved|extracted)|unavailable|missing)\b`,
      "i"
    ),
  ],
  // #575: "The supplied text ... contains only site navigation, newsletter prompts and
  // featured-content teasers" (run b8cc3de5, article c846c5d1) passed every check above. The
  // subject must be the material the analyzer was given, and the chrome must follow "only" at
  // once, so news about a pricing page or an editor's menus is not matched.
  [
    "page_chrome_only",
    /\b(?:supplied|provided|extracted|returned|scraped|fetched|source) (?:text|content|page|material)\b[^.;]{0,40}?\b(?:contains|contained|consists of|consisted of|includes|included|shows|showed|offered|has|had|is|was)\b (?:only|nothing but|little more than|mostly) (?:of )?(?:the )?(?:site |page |website )?(?:navigation|menus?|newsletter|sign-?up|subscription prompts|teasers?|related links|footer|boilerplate|site chrome)\b/i,
  ],
  [
    "inferred_from_url",
    /\b(?:inferred|guessed|derived|reconstructed) from (?:the )?url\b|\burl suggests\b|\bbased (?:solely |only )?on the url\b/i,
  ],
  // Describes the page as a consent dialog; news *about* consent banners has no such copula.
  [
    "consent_dialog",
    new RegExp(
      String.raw`\b(?:content|text|page|material|body)\b[^.;]{0,20}?\b(?:is|was|consists|contains|contained|shows|showed|appears|returned|offered)\b[^.;]{0,40}?\b${CONSENT_UI}\b`,
      "i"
    ),
  ],
];

// #586: the analyzer's name for the material it was handed. Article prose about scraping and
// extraction tools says "the scraped content", "the extracted text" or "the full text"; those
// subjects are left out, so only the analyzer's statement about its own input matches.
const ANALYZER_INPUT = String.raw`(?:(?:supplied|provided) (?:article |source |page )?(?:text|content|page|material|body|copy)|article(?:'s)? body|(?:article |story )?body copy)`;
const ONLY = String.raw`(?:only|nothing but|little more than|just)`;

/**
 * #586: the patterns the rewritten body is checked with. It is a whole article, and the site
 * covers scraping tools and consent products, so each pattern needs the analyzer's own subject
 * (`ANALYZER_INPUT`, or "the extracted page" for a consent wall) and an "only"-type quantifier
 * for chrome or a consent wall. Same codes as `DEGRADED_OUTPUT_PATTERNS`.
 */
export const DEGRADED_CONTENT_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "body_unavailable",
    new RegExp(
      String.raw`\b${ANALYZER_INPUT}\b[^.;:]{0,40}?\b(?:not (?:been )?(?:captured|available|accessible|provided|supplied|retrieved|extracted|included|loaded)|unavailable|inaccessible|missing|could not be (?:captured|retrieved|accessed|extracted|loaded))\b`,
      "i"
    ),
  ],
  [
    "body_not_retrieved",
    new RegExp(
      String.raw`\bno ${ANALYZER_INPUT}\b[^.;:]{0,30}?\b(?:available|provided|supplied|captured|retrieved|extracted|accessible|returned|included)\b` +
        String.raw`|\b(?:unable|failed|could not|couldn't|cannot|can't) (?:to )?(?:access|retrieve|extract|capture|load|read|fetch|obtain)\b[^.;:]{0,15}?\b${ANALYZER_INPUT}\b` +
        String.raw`|\b${ANALYZER_INPUT}\b[^.;:]{0,20}?\b(?:is|was|were|appears|came back) (?:empty|blank)\b` +
        String.raw`|\(\s*(?:body|text|content) (?:not (?:captured|available|supplied|retrieved|extracted)|unavailable|missing)\b`,
      "i"
    ),
  ],
  [
    "page_chrome_only",
    new RegExp(
      String.raw`\b(?:supplied|provided) (?:text|content|page|material)\b[^.;]{0,40}?\b(?:contains|contained|consists of|consisted of|includes|included|shows|showed|offered|has|had|is|was)\b ${ONLY} (?:of )?(?:the )?(?:site |page |website )?(?:navigation|menus?|newsletter|sign-?up|subscription prompts|teasers?|related links|footer|boilerplate|site chrome)\b`,
      "i"
    ),
  ],
  [
    "inferred_from_url",
    /\b(?:inferred|guessed|reconstructed) (?:solely |only |entirely )?from (?:the )?(?:article(?:'s)? |page )?url\b|\bbased (?:solely|only|entirely) on the url\b/i,
  ],
  [
    "consent_dialog",
    new RegExp(
      String.raw`\b(?:supplied (?:text|content|page|material)|provided (?:text|content|page|material)|extracted page)\b[^.;]{0,20}?\b(?:is|was|consists of|contains|contained|shows|showed|returned|offered)\b ${ONLY} (?:of )?(?:an? |the )?${CONSENT_UI}\b`,
      "i"
    ),
  ],
];

/**
 * #521: the checks an analysis title and summary fail as degraded output; empty
 * means neither says the body was missing. #575: `content` (the rewritten body), when
 * given, is checked as well and reported as `content: <code>`; #586: with the narrower
 * `DEGRADED_CONTENT_PATTERNS`, so article prose about scraping or consent tools passes.
 *
 * Fails closed: a title or summary that is not a non-blank string is itself a
 * failure (`title_missing`, `summary_missing`), never a pass. Other entries are
 * `<field>: body_unavailable | body_not_retrieved | page_chrome_only |
 * inferred_from_url | consent_dialog` (#521: body_not_retrieved; #575: page_chrome_only).
 */
export function findDegradedOutput(title: unknown, summary: unknown, content?: unknown): string[] {
  const failures: string[] = [];
  for (const [field, value] of [
    ["title", title],
    ["summary", summary],
  ] as const) {
    if (typeof value !== "string" || value.trim() === "") {
      failures.push(`${field}_missing`);
      continue;
    }
    for (const [code, pattern] of DEGRADED_OUTPUT_PATTERNS) {
      if (pattern.test(value)) failures.push(`${field}: ${code}`);
    }
  }
  // #575: `rewritten_content` is published as the article body, so a "no body" statement there
  // is refused too. It is optional: absent or blank adds no failure.
  if (typeof content === "string" && content.trim() !== "") {
    for (const [code, pattern] of DEGRADED_CONTENT_PATTERNS) {
      // #586: the analyzer's statements about its input only, never article prose
      if (pattern.test(content)) failures.push(`content: ${code}`);
    }
  }
  return failures.map((failure) => `degraded_output (${failure})`);
}

/**
 * #521: throws `SummaryRejectedError` when `findDegradedOutput` reports any
 * failure. No retry: the body caused it, and a second call sees the same body.
 */
export function assertNotDegradedOutput(title: unknown, summary: unknown, content?: unknown): void {
  const failures = findDegradedOutput(title, summary, content); // #575: content too
  if (failures.length > 0) throw new SummaryRejectedError(failures);
}

/**
 * #180: a summary that failed validation on the retry as well, or (#521) an
 * analysis whose title or summary is degraded output, which is not retried.
 *
 * `reason` is what the candidate outcome records; it names every failed check.
 */
export class SummaryRejectedError extends Error {
  readonly failures: readonly string[];
  readonly reason: string;

  constructor(failures: readonly string[]) {
    const reason = `summary_rejected: ${failures.join("; ")}`;
    super(reason);
    this.name = "SummaryRejectedError";
    this.failures = failures;
    this.reason = reason;
  }
}
