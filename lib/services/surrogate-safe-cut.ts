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
