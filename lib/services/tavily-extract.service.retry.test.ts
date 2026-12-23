import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderApiError } from "./provider-api-error";
import { TavilyExtractService } from "./tavily-extract.service";

/**
 * Regression tests for #125 — code-critic follow-up on bbf43787 (MEDIUM).
 *
 * Why: automated-ingestion.rate-limit.test.ts mocks TavilyExtractService
 * .extractContent() directly, so it never exercises the real retry-exhaustion
 * throw this fix added (tavily-extract.service.ts:214-227), nor
 * extractBatch()'s catch-to-null wrapper around it (:247-258) added to keep
 * extractBatch's "null for failed extractions" contract intact now that
 * extractContent can throw. Neither had a direct test.
 *
 * What: Drives the REAL extractContent()/extractBatch() against a mocked
 * fetch that always returns HTTP 429, with fake timers standing in for the
 * exponential-backoff delays between retries (real delays would make this
 * test take ~3s). Asserts extractContent throws once retries are exhausted,
 * and extractBatch instead resolves to { url, content: null } for that URL.
 *
 * Test: `npx vitest run lib/services/tavily-extract.service.retry.test.ts`.
 */

const RATE_LIMITED_URL = "https://devin.ai/desktop";

function mock429Fetch() {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: false,
    status: 429,
    text: async () => "Too Many Requests",
  } as unknown as Response);
}

describe("TavilyExtractService - retry exhaustion", () => {
  let service: TavilyExtractService;

  beforeEach(() => {
    vi.useFakeTimers();
    service = new TavilyExtractService("test-key");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("extractContent throws once all retries are exhausted on a persistent 429", async () => {
    const fetchSpy = mock429Fetch();

    const call = service.extractContent(RATE_LIMITED_URL);
    // Attach the rejection handler BEFORE advancing timers: `call` rejects
    // while timers are draining below, and attaching `.rejects` only after
    // that point leaves it briefly unhandled (Node flags it as an unhandled
    // rejection even though this test goes on to await it correctly).
    const assertion = expect(call).rejects.toThrow(/429/);
    await vi.runAllTimersAsync();
    await assertion;

    // 3 attempts total (this.maxRetries), not one.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("extractBatch keeps its null-for-failed contract instead of throwing", async () => {
    mock429Fetch();

    const batchCall = service.extractBatch([RATE_LIMITED_URL]);
    await vi.runAllTimersAsync();
    const results = await batchCall;

    expect(results).toEqual([{ url: RATE_LIMITED_URL, content: null }]);
  });
});

/**
 * #516: the 2026-12-19 run sent `https://press@openai.com/...`; Tavily answered 400
 * "Validation Error: Invalid URL format" and the case-sensitive 'invalid url' check let all
 * three attempts run.
 */
describe("TavilyExtractService - invalid URL (#516)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not retry a 400 'Invalid URL format'", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 400,
      text: async () =>
        '{"detail":{"error":"All URLs failed validation.","failed_results":[{"error":"Validation Error: Invalid URL format"}]}}',
    } as unknown as Response);

    const call = new TavilyExtractService("test-key").extractContent("https://bad.example/x");
    await vi.runAllTimersAsync();

    await expect(call).resolves.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends the URL without userinfo", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ raw_content: "body" }], response_time: 0.1 }),
    } as unknown as Response);

    await new TavilyExtractService("test-key").extractContent("https://press@openai.com/index/x");

    expect(JSON.parse(fetchSpy.mock.calls[0][1]?.body as string).urls).toEqual(["https://openai.com/index/x"]);
  });
});

/**
 * #575: lowercasing the text checks (#516) made a Tavily 402, 429 or 432 whose body names the
 * "API key" return null, so a billing failure was reported as "no content".
 */
describe("TavilyExtractService - provider error naming the API key (#575)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([402, 429, 432])("throws ProviderApiError for a %i whose text says 'API key'", async (status) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status,
      text: async () => '{"detail":{"error":"This request exceeds your plan\'s limit for this API key."}}',
    } as unknown as Response);

    const call = new TavilyExtractService("test-key").extractContent("https://news.example/x");
    const assertion = expect(call).rejects.toSatisfy(
      (error: unknown) => error instanceof ProviderApiError && error.provider === "tavily" && error.status === status
    );
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

/**
 * #586: the #575 arm keyed on the text "api key". A 402, 429 or 432 whose body carries "404" or
 * "invalid url" (a request id, an echoed URL) still returned null and skipped the billing alarm.
 */
describe("TavilyExtractService - billing or quota status whose text says 404 (#586)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [402, '{"detail":"Payment required","request_id":"req-404a91"}'],
    [429, '{"detail":"Too many requests for https://news.example/invalid url"}'],
    [432, '{"detail":"Plan limit reached","request_id":"404-77c1"}'],
  ])("throws ProviderApiError for a %i, never null", async (status, body) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status,
      text: async () => body,
    } as unknown as Response);

    const call = new TavilyExtractService("test-key").extractContent("https://news.example/x");
    const assertion = expect(call).rejects.toSatisfy(
      (error: unknown) => error instanceof ProviderApiError && error.provider === "tavily" && error.status === status
    );
    await vi.runAllTimersAsync();
    await assertion;
  });
});
