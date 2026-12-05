/**
 * Post-deploy cache warm decisions (#487).
 *
 * Why: each Production deploy purges the ISR cache, so the first visitor pays a cold
 * render. The warm must run for Production only, and a failed warm must never fail.
 * What: feeds GitHub `deployment_status` payloads (the shape vercel[bot] posts) and
 * fake fetch results to scripts/lib/warm-after-deploy.mjs.
 * Test: runs under `npm run test:unit`; no network.
 */
import { describe, expect, it } from "vitest";
import {
  formatWarmResult,
  isProductionDeployment,
  regionFromVercelId,
  warmAll,
  warmTargets,
} from "../../scripts/lib/warm-after-deploy.mjs";

const event = (state: string, environment: string, production_environment = false) => ({
  deployment: { environment, production_environment },
  deployment_status: { state, environment },
});

describe("isProductionDeployment", () => {
  it.each([
    ["success", "Production", true],
    ["success", "Production – ai-power-ranking", true],
    ["success", "production", true],
    ["success", "Preview", false],
    ["success", "Preview – ai-power-ranking", false],
    ["success", "Pre-Production", false],
    ["pending", "Production", false],
    ["failure", "Production", false],
    ["error", "Production", false],
    ["in_progress", "Production", false],
  ])("state=%s environment=%s -> %s", (state, environment, expected) => {
    expect(isProductionDeployment(event(state, environment))).toBe(expected);
  });

  it("accepts GitHub's production_environment flag", () => {
    expect(isProductionDeployment(event("success", "live", true))).toBe(true);
  });

  it("rejects a missing or non-deployment payload", () => {
    expect(isProductionDeployment(undefined)).toBe(false);
    expect(isProductionDeployment({})).toBe(false);
    expect(isProductionDeployment({ deployment_status: { state: "success" } })).toBe(false);
  });
});

describe("warmTargets", () => {
  // #499: home and rankings in every locale, English first, from the shared list.
  it("returns home and rankings once each per locale, /en first, trailing slash stripped", () => {
    const targets = warmTargets("https://aipowerranking.com/");
    expect(targets.slice(0, 4)).toEqual([
      "https://aipowerranking.com/en",
      "https://aipowerranking.com/en/rankings",
      "https://aipowerranking.com/de",
      "https://aipowerranking.com/de/rankings",
    ]);
    expect(targets).toHaveLength(20);
    expect(new Set(targets).size).toBe(20);
  });
});

describe("regionFromVercelId", () => {
  it("takes the region before the last '::' segment", () => {
    expect(regionFromVercelId("iad1::iad1::abcde-1733200000000-0123456789ab")).toBe("iad1");
    expect(regionFromVercelId("cle1::sfo1::xyz-1-2")).toBe("sfo1");
  });
  it("returns unknown for a missing or malformed header", () => {
    expect(regionFromVercelId(undefined)).toBe("unknown");
    expect(regionFromVercelId("")).toBe("unknown");
    expect(regionFromVercelId("garbage")).toBe("unknown");
  });
});

describe("formatWarmResult", () => {
  it("logs status, cache header, age and region", () => {
    const line = formatWarmResult({
      url: "https://aipowerranking.com/en",
      status: 200,
      headers: { "x-vercel-cache": "MISS", "x-vercel-id": "iad1::iad1::a-1-2", age: "0" },
      ms: 2412,
    });
    expect(line).toBe(
      "WARM https://aipowerranking.com/en status=200 x-vercel-cache=MISS age=0 region=iad1 ms=2412"
    );
  });
  it("logs a failed request without throwing", () => {
    const line = formatWarmResult({ url: "https://x/en", error: "TimeoutError: aborted", ms: 30000 });
    expect(line).toBe("WARM-FAILED https://x/en error=TimeoutError: aborted ms=30000");
  });
  it("logs missing headers as unknown, never a guess", () => {
    const line = formatWarmResult({ url: "https://x/en", status: 503, headers: {}, ms: 5 });
    expect(line).toBe("WARM https://x/en status=503 x-vercel-cache=unknown age=unknown region=unknown ms=5");
  });
});

describe("warmAll", () => {
  it("requests each target once and returns a line per target", async () => {
    const calls: string[] = [];
    const fetchPage = async (url: string) => {
      calls.push(url);
      return { status: 200, headers: { "x-vercel-cache": "MISS" }, ms: 10 };
    };
    const targets = warmTargets("https://aipowerranking.com");
    const lines = await warmAll(targets, fetchPage);
    expect(calls).toEqual(targets);
    expect(lines).toHaveLength(targets.length);
    expect(lines[0]).toMatch(/^WARM https:\/\/aipowerranking.com\/en status=200 x-vercel-cache=MISS/);
  });

  it("does not throw when a request fails, and still warms the next target", async () => {
    const fetchPage = async (url: string) => {
      if (url.endsWith("/en")) throw new Error("ECONNRESET");
      return { status: 200, headers: { "x-vercel-cache": "MISS" }, ms: 10 };
    };
    const lines = await warmAll(warmTargets("https://x"), fetchPage);
    expect(lines[0]).toMatch(/^::warning::WARM-FAILED https:\/\/x\/en error=Error: ECONNRESET/);
    expect(lines[1]).toMatch(/^WARM https:\/\/x\/en\/rankings status=200/);
  });
});

// #524: a 3xx/4xx/5xx response means the page was not warmed; it must be a GitHub warning.
describe("warmAll status annotations", () => {
  it.each([301, 404, 503])("status %s produces a ::warning:: line with the URL and status", async (status) => {
    const fetchPage = async () => ({ status, headers: {}, ms: 5 });
    const lines = await warmAll(["https://x/en", "https://x/en/rankings"], fetchPage);
    expect(lines).toHaveLength(2);
    for (const [i, url] of ["https://x/en", "https://x/en/rankings"].entries()) {
      expect(lines[i].startsWith(`::warning::WARM ${url} status=${status} `)).toBe(true);
    }
  });

  it("a 200 produces a plain WARM line with no warning", async () => {
    const fetchPage = async () => ({ status: 200, headers: {}, ms: 5 });
    const lines = await warmAll(["https://x/en"], fetchPage);
    expect(lines[0]).toMatch(/^WARM https:\/\/x\/en status=200 /);
    expect(lines.some((l) => l.includes("::warning::"))).toBe(false);
  });

  it("a non-2xx page does not stop the next page from being warmed", async () => {
    const calls: string[] = [];
    const fetchPage = async (url: string) => {
      calls.push(url);
      return { status: url.endsWith("/en") ? 503 : 200, headers: {}, ms: 5 };
    };
    const lines = await warmAll(["https://x/en", "https://x/en/rankings"], fetchPage);
    expect(calls).toEqual(["https://x/en", "https://x/en/rankings"]);
    expect(lines[0]).toMatch(/^::warning::WARM https:\/\/x\/en status=503 /);
    expect(lines[1]).toMatch(/^WARM https:\/\/x\/en\/rankings status=200 /);
  });
});
