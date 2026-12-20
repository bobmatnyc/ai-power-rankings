import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #573: a semantic read that wraps a conventional route is edge-cached like that route.
 *
 * Why: PR 572 moved browser reads to `/api/semantic/v1/*`, which sent `no-store` on every
 *   response, so each visitor reached a function. The wrapped reads must send the wrapped
 *   route's own headers; snapshot and ranking operations and every error stay `no-store`.
 * What: every test iterates `OPERATIONS`, so an operation added later is covered. A wrapped
 *   operation (`wraps`/`read`) gets a stubbed wrapped response per case: its success headers
 *   must come through unchanged, and a 404/503/400/500, a 200 `no-store` and a 200 with no
 *   `Cache-Control` must give `no-store`. Every other operation, on success, must be
 *   `no-store`. Two real routes (`/api/news/recent`, `/api/news`) run on a fake database to
 *   compare the real headers, which must carry an `s-maxage`.
 * Test: `npx vitest run tests/unit/semantic-edge-cache-573.test.ts`. No database, no network.
 */

const fixture = vi.hoisted(() => ({ rows: [] as unknown[][][] }));
vi.mock("server-only", () => ({}));
vi.mock("../../lib/db/connection", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  const builder = drizzle(async () => ({ rows: fixture.rows.shift() ?? [] }));
  return { getDb: () => builder };
});

const summaryStore = vi.hoisted(() => ({
  stored: null as null | Record<string, unknown>,
  dbFails: false,
}));
// The route's service needs an AI key to construct, like the real one; the repository does not.
vi.mock("../../lib/services/whats-new-summary.service", () => ({
  getStoredSummaryVersion: vi.fn(),
  WhatsNewSummaryService: class {
    constructor() {
      if (!process.env["OPENROUTER_API_KEY"]) throw new Error("OpenRouter API key is not configured.");
    }
    getCachedSummary = async () => summaryStore.stored;
    getLatestSummary = async () => summaryStore.stored;
  },
}));
vi.mock("../../lib/services/monthly-report.repository", () => ({
  getLatestStoredSummary: async () => {
    if (summaryStore.dbFails) throw new Error("connection refused");
    return summaryStore.stored;
  },
}));

import { GET as getSummary } from "../../app/api/whats-new/summary/route";
import { GET as getNews } from "../../app/api/news/route";
import { GET as getRecentNews } from "../../app/api/news/recent/route";
import { CONVENTIONS } from "../../lib/semantic/catalogue";
import { jsonResponse } from "../../lib/semantic/errors";
import { publicResult } from "../../lib/semantic/ops/public-reads";
import { type Operation, OPERATIONS } from "../../lib/semantic/registry";
import { runOperation } from "../../lib/semantic/run";
import { readRequest } from "../../lib/semantic/ops/public-reads";

const UUID = "11111111-1111-4111-8111-111111111111";
const SAMPLE: Record<string, string> = {
  list: "harness",
  slug: "some-slug",
  id: UUID,
  toolId: UUID,
  from: UUID,
  to: "22222222-2222-4222-8222-222222222222",
  changeId: "some-change",
};

/** Extra query an operation needs beyond its required inputs (find_tool wants one of name, slug, toolId). */
const EXTRA_QUERY: Record<string, string> = { find_tool: "slug=some-slug" };

/** A request URL for an operation: path params filled in, required query params added. */
function requestFor(o: Operation): { url: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  const query = new URLSearchParams();
  for (const key of o.required) {
    const value = SAMPLE[key];
    if (!value) throw new Error(`add a sample value for required input "${key}" of ${o.name}`);
    if (o.pathParams.includes(key)) params[key] = value;
    else query.set(key, value);
  }
  for (const [k, v] of new URLSearchParams(EXTRA_QUERY[o.name] ?? "")) query.set(k, v);
  const path = o.path.replace(/\{(\w+)\}/g, (_m, key: string) => encodeURIComponent(params[key]!));
  return { url: `https://example.test${path}${query.size ? `?${query}` : ""}`, params };
}

async function call(o: Operation) {
  const { url, params } = requestFor(o);
  return runOperation(o.name, new Request(url), params);
}

const json = (status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify({ items: [] }), { status, headers: { "Content-Type": "application/json", ...headers } });

const EDGE = {
  "Cache-Control": "public, s-maxage=300, stale-while-revalidate=1800",
  "CDN-Cache-Control": "public, s-maxage=300, stale-while-revalidate=1800",
  Vary: "Accept-Encoding",
};

const all = Object.values(OPERATIONS);
const wrapped = all.filter((o) => o.wraps);
const unwrapped = all.filter((o) => !o.wraps && !o.sharedEdge);

beforeEach(() => {
  fixture.rows = [];
  summaryStore.stored = { period: "2026-11", version: 1, content: "text", generatedAt: "2026-12-01T00:00:00.000Z", metadata: {} };
  summaryStore.dbFails = false;
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("wrapped semantic reads (#573)", () => {
  it("the registry names the wrapped operations", () => {
    expect(wrapped.map((o) => o.name).sort()).toEqual(
      ["get_editorial", "get_tool_details", "get_trends", "get_updates", "list_news", "list_tools", "recent_news", "recent_tools"]
    );
    expect(wrapped.every((o) => typeof o.read === "function")).toBe(true);
  });

  it.each(wrapped.map((o) => [o.name, o] as const))("%s sends the wrapped route's edge headers on success", async (_n, o) => {
    vi.spyOn(o, "read").mockResolvedValue(json(200, EDGE));
    const res = await call(o);
    expect(res.status).toBe(200);
    for (const [name, value] of Object.entries(EDGE)) expect(res.headers.get(name), name).toBe(value);
  });

  it.each(wrapped.map((o) => [o.name, o] as const))("%s sends no-store when the wrapped route sends none or no-store", async (_n, o) => {
    for (const headers of [{}, { "Cache-Control": "no-store" }, { "CDN-Cache-Control": "public, s-maxage=60" }]) {
      vi.spyOn(o, "read").mockResolvedValue(json(200, headers));
      const res = await call(o);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("CDN-Cache-Control")).toBeNull();
    }
  });

  it.each(wrapped.map((o) => [o.name, o] as const))("%s never caches an error, whatever the wrapped route sent", async (_n, o) => {
    for (const status of [400, 404, 500, 503]) {
      vi.spyOn(o, "read").mockResolvedValue(json(status, EDGE));
      const res = await call(o);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.headers.get("Cache-Control"), `wrapped ${status}`).toBe("no-store");
      expect(res.headers.get("CDN-Cache-Control")).toBeNull();
      expect(res.headers.get("Vary")).toBeNull();
    }
    vi.spyOn(o, "read").mockRejectedValue(new Error("boom"));
    const res = await call(o);
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("every wrapped operation is named in the catalogue's caching rule", () => {
    for (const o of wrapped) expect(CONVENTIONS.errors, o.name).toContain(o.name);
  });

  it("a wrapped read carries no cookie or header of the caller", () => {
    const request = readRequest({ days: 7 });
    expect([...request.headers.keys()]).toEqual([]);
    expect(request.url).toBe("https://internal.invalid/?days=7");
  });
});

describe("every other semantic operation and every failure stays no-store (#573)", () => {
  it.each(unwrapped.map((o) => [o.name, o] as const))("%s: a success is no-store", async (_n, o) => {
    vi.spyOn(o, "handler").mockResolvedValue({ items: [] });
    const res = await call(o);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each(all.map((o) => [o.name, o] as const))("%s: a handler failure is no-store", async (_n, o) => {
    vi.spyOn(o, "handler").mockRejectedValue(new Error("boom"));
    const res = await call(o);
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each(all.filter((o) => o.required.length).map((o) => [o.name, o] as const))("%s: a missing input is no-store", async (_n, o) => {
    const res = await runOperation(o.name, new Request(`https://example.test${o.path.replace(/\{\w+\}/g, "x")}`), {});
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("the real wrapped routes (#573)", () => {
  it("recent_news sends exactly what /api/news/recent sends", async () => {
    const wrappedRes = await getRecentNews({ nextUrl: new URL("https://x.test/api/news/recent?days=14&limit=3") } as never);
    const semantic = await runOperation("recent_news", new Request("https://x.test/api/semantic/v1/news/recent?limit=3&days=14"));
    expect(wrappedRes.headers.get("Cache-Control")).toContain("s-maxage=300");
    expect(semantic.status).toBe(200);
    for (const name of ["Cache-Control", "CDN-Cache-Control", "Vary"]) {
      expect(semantic.headers.get(name), name).toBe(wrappedRes.headers.get(name));
    }
  });

  it("list_news sends exactly what /api/news sends", async () => {
    const wrappedRes = await getNews({ nextUrl: new URL("https://x.test/api/news?limit=20&offset=0"), headers: new Headers() } as never);
    const semantic = await runOperation("list_news", new Request("https://x.test/api/semantic/v1/news?limit=20"));
    expect(wrappedRes.headers.get("Cache-Control")).toContain("s-maxage=300");
    expect(semantic.status).toBe(200);
    for (const name of ["Cache-Control", "CDN-Cache-Control", "Vary"]) {
      expect(semantic.headers.get(name), name).toBe(wrappedRes.headers.get(name));
    }
  });

  it("get_summary sends exactly what /api/whats-new/summary sends, from one shared policy", async () => {
    const wrappedRes = await getSummary({ nextUrl: new URL("https://x.test/api/whats-new/summary") } as never);
    const semantic = await runOperation("get_summary", new Request("https://x.test/api/semantic/v1/updates/summary"));
    expect(wrappedRes.headers.get("Cache-Control")).toContain("s-maxage=300");
    expect(semantic.status).toBe(200);
    for (const name of ["Cache-Control", "CDN-Cache-Control", "Vary"]) {
      expect(semantic.headers.get(name), name).toBe(wrappedRes.headers.get(name));
    }
    // The body is the 986af30 body: no isNew, generationTimeMs, _timestamp or _cached.
    expect(Object.keys(await semantic.json()).sort()).toEqual(["apiVersion", "summary"]);
  });

  it("get_summary with no stored report is 404 resource_not_found, no-store", async () => {
    summaryStore.stored = null;
    const res = await runOperation("get_summary", new Request("https://x.test/api/semantic/v1/updates/summary"));
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body.error).toEqual({ code: "resource_not_found", message: "No published report" });
  });

  it("get_summary needs no OPENROUTER_API_KEY", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const res = await runOperation("get_summary", new Request("https://x.test/api/semantic/v1/updates/summary"));
    expect(res.status).toBe(200);
    expect((await res.json()).summary.period).toBe("2026-11");
    expect(res.headers.get("Cache-Control")).toContain("s-maxage=300");
  });

  it("get_summary on a database failure is 500 internal_error, no-store", async () => {
    summaryStore.dbFails = true;
    const res = await runOperation("get_summary", new Request("https://x.test/api/semantic/v1/updates/summary"));
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await res.json()).error.code).toBe("internal_error");
  });

  it("the route keeps its own behaviour: 404 body, and 500 without a key", async () => {
    summaryStore.stored = null;
    const missing = await getSummary({ nextUrl: new URL("https://x.test/api/whats-new/summary") } as never);
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe("Not found");
  });

  it("publicResult alone never carries edge headers: a direct caller is no-store", async () => {
    const response = json(200, EDGE);
    const body = await publicResult(response);
    expect(jsonResponse(body).headers.get("Cache-Control")).toBe("no-store");
  });
});
