/**
 * Query-param sanitisers for the OG image routes (app/api/og/tool, app/api/og/ranking).
 *
 * Why: #510 — the routes render query params straight into a Satori tree; a bad value
 * must degrade to a fallback, never throw mid-stream (Satori errors surface as a 500).
 * What: trims and clips text, and parses bounded integers, returning undefined when invalid.
 * Test: `tests/unit/og-routes-params-510.test.ts`
 */

/** Trims `value` and clips it to `max` characters with an ellipsis; empty → undefined. */
export function clipText(value: string | null | undefined, max: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Parses a finite number in [min, max] and rounds it; anything else → undefined. */
export function parseBoundedInt(value: string | null | undefined, min: number, max: number): number | undefined {
  if (value == null || value.trim() === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const rounded = Math.round(n);
  return rounded >= min && rounded <= max ? rounded : undefined;
}
