import { describe, expect, it } from "vitest";

/**
 * #167: the classifier that decides whether a provider error is a billing / credit
 * failure (which must fail the run) or anything else (which must not).
 *
 * Test: `npx vitest run lib/services/provider-billing-errors.test.ts`.
 */

import {
  ProviderBillingFailures,
  providerAuthCondition,
  providerBillingCondition,
} from "./provider-billing-errors";

describe("providerBillingCondition (#167)", () => {
  it.each([
    [
      'Tavily API error: 402 - {"detail":{"error":"Your account is currently disabled because of an unpaid pay-as-you-go balance."}}',
      "HTTP 402 Payment Required",
    ],
    ["Failed to fetch article with Jina.ai: Jina.ai API error (402): Payment Required", "HTTP 402 Payment Required"],
    ["402 InsufficientBalanceError", "HTTP 402 Payment Required"],
    [
      "OpenRouter generation failed: This request requires more credits, or fewer max_tokens. You requested up to 1000 tokens, but can only afford 648.",
      "insufficient credits",
    ],
    ["OpenRouter request failed: insufficient credits", "insufficient credits"],
  ])("classifies %s as billing", (message, condition) => {
    expect(providerBillingCondition(message)).toBe(condition);
  });

  it.each([
    "Brave Search API error: 429 Request rate limit exceeded",
    "Tavily Extract API error: 429 - Too Many Requests",
    "Jina.ai blocked by source (403): Forbidden",
    "Failed to ingest https://example.com/posts/402: Request timed out",
    "OpenRouter API error (500)",
    "Assessment failed - using default scores",
    // #167: a paywalled site's own 402 / balance text, relayed by Tavily Extract or a direct fetch.
    "Extraction failed: 402 Payment Required",
    "Extraction failed: insufficient balance to read this article",
    "Extraction failed: insufficient credits — subscribe to continue reading",
    "Failed to ingest https://paywalled.example.com/a: Failed to extract content from URL: Failed to fetch URL: 402 Payment Required",
    // #167: a URL that carries 402 next to error/status words.
    "Failed to ingest https://example.com/error/402: Request timed out",
    "Failed to ingest https://example.com/a?status=402: Request timed out",
  ])("does not classify %s as billing", (message) => {
    expect(providerBillingCondition(message)).toBeNull();
  });
});

describe("ProviderBillingFailures (#167)", () => {
  it("keeps one reason per provider and names the provider and the condition", () => {
    const failures = new ProviderBillingFailures();
    failures.note("jina", "Jina.ai API error (402): Payment Required");
    failures.note("jina", "Jina.ai API error (402): Payment Required");
    failures.note("brave", "Brave Search API error: 429 Request rate limit exceeded");

    expect(failures.reasons()).toHaveLength(1);
    expect(failures.reasons()[0]).toMatch(/^Provider billing error \[jina\]: HTTP 402 Payment Required/);
  });
});

describe("providerAuthCondition (#367)", () => {
  it.each([
    [401, "HTTP 401 Unauthorized"],
    [403, "HTTP 403 Forbidden"],
    [402, null],
    [429, null],
    [undefined, null],
  ] as const)("status %s -> %s", (status, condition) => {
    expect(providerAuthCondition(status)).toBe(condition);
  });
});

describe("ProviderBillingFailures auth reasons (#367)", () => {
  it("records an auth reason only from a provider status, never from message text", () => {
    const failures = new ProviderBillingFailures();
    // A site's 401 relayed as text, with no provider status: not an auth failure.
    failures.note("tavily", "Extraction failed: 401 Unauthorized");
    expect(failures.reasons()).toEqual([]);

    failures.note("tavily", "Tavily API error: 401 - invalid API key", 401);
    expect(failures.reasons()).toHaveLength(1);
    expect(failures.reasons()[0]).toMatch(/^Provider auth error \[tavily\]: HTTP 401 Unauthorized — Tavily API error/);
  });
});

describe("ProviderBillingFailures excerpt cut (#552)", () => {
  it("never ends a reason in a lone surrogate when an emoji straddles the excerpt cut", () => {
    // #552: the reason reaches error_log (jsonb). "Jina.ai API error (402)" is 23
    // units; 176 more put the emoji at units 199-200 of the 200-unit excerpt.
    const head = "Jina.ai API error (402)" + "x".repeat(176);
    const failures = new ProviderBillingFailures();
    failures.note("jina", `${head}\u{1F600} tail`);

    const [reason] = failures.reasons();
    expect(reason?.isWellFormed(), JSON.stringify(reason)).toBe(true);
    expect(reason?.endsWith(` — ${head}`)).toBe(true);
  });
});
