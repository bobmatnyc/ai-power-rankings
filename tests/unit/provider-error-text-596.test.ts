import { describe, expect, it } from "vitest";
import { safeProviderErrorText } from "../../lib/services/provider-error-text";

/**
 * Why: #596 — search provider error text is stored, logged and sent to a webhook.
 * What: No key, token or URL survives; the fault stays readable; long input stays fast.
 * Test: `npx vitest run tests/unit/provider-error-text-596.test.ts`.
 */
// Fake keys, joined at run time so a secret scanner does not read them as real ones.
const SHORT_KEY = ["short", "9"].join("");
const LONG_KEY = ["BSA", "abcdefghij", "KLMNOP", "1234567"].join("");

describe("safeProviderErrorText (#596)", () => {
  it.each([
    ["the caller's own short key", "key abc-1 is invalid", "abc-1"],
    ["a request URL", "GET https://api.search.brave.com/res/v1/web/search?q=cursor failed", "api.search.brave.com"],
    ["a bearer token", "sent Bearer abc.def", "abc.def"],
    ["a JSON api_key", JSON.stringify({ api_key: SHORT_KEY }), SHORT_KEY],
    ["an escaped JSON token", String.raw`{\"token\": \"short9\"}`, "short9"],
    ["a query parameter key", "path?api_key=short9&q=1", "short9"],
    ["a Tavily key", "tvly-dev-Ab1 rejected", "tvly-dev-Ab1"],
    ["a bare long token", `rejected ${LONG_KEY}`, LONG_KEY],
  ])("removes %s", (_label, text, forbidden) => {
    const safe = safeProviderErrorText(text, "abc-1");
    expect(safe).not.toContain(forbidden);
    expect(safe).toContain("[redacted]");
  });

  it("keeps the provider's reason and error code", () => {
    const quota = "Tavily API error: 433 - This request exceeds the pay-as-you-go limit";
    expect(safeProviderErrorText(quota)).toBe(quota);
    expect(safeProviderErrorText("code SUBSCRIPTION_TOKEN_INVALID")).toBe("code SUBSCRIPTION_TOKEN_INVALID");
  });

  it("drops the word a length cut lands in, so no key fragment is left", () => {
    // The URL shrinks to one marker, which would bring the cut key into the output.
    const text = `https://x.example/${"a".repeat(1970)} BSAsecret1234567890abcdef`;
    expect(safeProviderErrorText(text)).toBe("[redacted]");
  });

  it.each(["a", "key ", "key:", "http://", "bearer ", '\\"', "tvly-", " "])(
    "bounds a 2 MB body of %j in time and length",
    (unit) => {
      const started = performance.now();
      const safe = safeProviderErrorText(unit.repeat(Math.ceil(2_000_000 / unit.length)));
      expect(performance.now() - started).toBeLessThan(500);
      expect(safe.length).toBeLessThanOrEqual(300);
    }
  );
});
