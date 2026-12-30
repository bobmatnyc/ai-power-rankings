/**
 * Provider error text made safe to record (#596).
 *
 * Why: a search provider's error body reaches the run's error_log, the log, the cron
 * response and the alert webhook. It can quote a key, a token or the request URL.
 */

import { cutWithoutLoneSurrogate } from "./surrogate-safe-cut";

/** Longest input the patterns read; a provider can answer with a whole HTML page. */
const MAX_INPUT_CHARS = 2000;
/** Longest text returned. */
const MAX_OUTPUT_CHARS = 300;

const REDACTED = "[redacted]";
// Every quantifier is bounded or runs over one character class, so each pass is linear.
const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>]+/gi;
const BEARER_PATTERN = /\bbearer\s{1,3}\S+/gi;
const LABELLED_PATTERN = /(key|token|secret|password)([\\"']{0,3}\s{0,3}[:=]\s{0,3}[\\"']{0,3})[^\s"',}&]+/gi;
const TAVILY_KEY_PATTERN = /\btvly-\S+/gi;
const TOKEN_LIKE_PATTERN = /[A-Za-z0-9_+/=-]{20,}/g;
/** A provider's error code (`SUBSCRIPTION_TOKEN_INVALID`), kept because it names the fault. */
const ERROR_CODE_PATTERN = /^[A-Z_]+$/;

/**
 * Why: #596 — see the module comment.
 * What: `text` with `secret` (the caller's own key), URLs, bearer and labelled
 * credentials, and any run of 20 or more key-like characters replaced by `[redacted]`,
 * cut to MAX_OUTPUT_CHARS. Input past MAX_INPUT_CHARS is dropped at a space, so a cut
 * never leaves a key fragment too short to recognise.
 * Test: `tests/unit/provider-error-text-596.test.ts`.
 */
export function safeProviderErrorText(text: string, secret = ""): string {
  let safe = secret ? text.split(secret).join(REDACTED) : text;
  if (safe.length > MAX_INPUT_CHARS) {
    const bounded = safe.slice(0, MAX_INPUT_CHARS);
    safe = bounded.slice(0, Math.max(0, bounded.lastIndexOf(" ")));
  }
  safe = safe
    .replace(URL_PATTERN, REDACTED)
    .replace(BEARER_PATTERN, REDACTED)
    .replace(LABELLED_PATTERN, `$1$2${REDACTED}`)
    .replace(TAVILY_KEY_PATTERN, REDACTED)
    .replace(TOKEN_LIKE_PATTERN, (run) => (ERROR_CODE_PATTERN.test(run) ? run : REDACTED));
  return cutWithoutLoneSurrogate(safe, MAX_OUTPUT_CHARS);
}
