/**
 * Why: #537 — Postgres jsonb rejects a lone UTF-16 surrogate, so a cut that
 * halves an emoji would fail the whole candidate_outcomes write. #552 — the
 * same holds for error_log, fed by the ingestion service and by
 * provider-billing-errors, so the helper lives here to avoid an import cycle.
 * What: `text` cut to at most `max` UTF-16 code units; when the cut would end
 * on a high surrogate, that unit is dropped too, so the result is one shorter.
 * Test: `cutWithoutLoneSurrogate` and emoji cases in automated-ingestion.candidate-outcomes.test.ts;
 * `ProviderBillingFailures excerpt cut (#552)` in provider-billing-errors.test.ts.
 */
export function cutWithoutLoneSurrogate(text: string, max: number): string {
  const cut = text.substring(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.substring(0, cut.length - 1) : cut;
}

/**
 * Why: #554 — an uncut provider error message can still carry a lone UTF-16
 * surrogate into a jsonb run-row column; Postgres rejects the UPDATE and the
 * run row stays `running`. The per-cut fixes cannot cover an uncut source.
 * What: Returns `value` with every string, and every object key, at any depth
 * passed through `String.prototype.toWellFormed` (a lone surrogate becomes
 * U+FFFD). Arrays and plain objects are copied; other values pass through.
 * Test: `tests/unit/updaterun-wellformed-554.test.ts`.
 */
export function toWellFormedDeep<T>(value: T): T {
  if (typeof value === "string") return value.toWellFormed() as T;
  if (Array.isArray(value)) return value.map((item) => toWellFormedDeep(item)) as T;
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key.toWellFormed(), toWellFormedDeep(item)])
    ) as T;
  }
  return value;
}
