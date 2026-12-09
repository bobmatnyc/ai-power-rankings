import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * The public what's-new summary and company list GETs after the site admin
 * removal (ar-Tfi).
 *
 * Why: the admin-only POST handlers of `/api/whats-new/summary` and
 * `/api/companies` were removed with the site admin, and the `/api/data/*`
 * and `/api/ai/analyze-news` routes this file used to cover are gone. The two
 * GETs are public and used by the what's-new page and modal, so they must
 * keep answering anonymous visitors exactly as before, and generation must
 * stay out of reach of an anonymous request.
 * What: Calls each route module with Clerk, the database and the summary
 * service replaced. Neither module exports POST any more; the summary GET
 * serves stored summaries without an auth lookup and never generates; the
 * company GET lists, sorts and pages companies without an auth lookup.
 * Test: `npx vitest run tests/unit/auth-hardening.test.ts`. No database
 * access, no network.
 */

const clerk = vi.hoisted(() => ({ auth: vi.fn(), currentUser: vi.fn() }));

const touched = vi.hoisted(() => ({
  getDb: vi.fn(() => ({})),
  summaryService: vi.fn(),
  getCachedSummary: vi.fn(),
  getLatestSummary: vi.fn(),
  generateMonthlySummary: vi.fn(),
  llmFetch: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => clerk);
vi.mock("../../lib/db/connection", () => ({ getDb: touched.getDb }));
vi.mock("../../lib/services/whats-new-summary.service", () => ({
  WhatsNewSummaryService: class {
    constructor() {
      touched.summaryService();
    }
    getCachedSummary = touched.getCachedSummary;
    getLatestSummary = touched.getLatestSummary;
    generateMonthlySummary = touched.generateMonthlySummary;
  },
}));

const companyRepo = vi.hoisted(() => ({
  create: vi.fn(),
  findAll: vi.fn(async () => [] as Array<Record<string, unknown>>),
  search: vi.fn(async () => [] as Array<Record<string, unknown>>),
  findBySize: vi.fn(async () => [] as Array<Record<string, unknown>>),
}));
vi.mock("../../lib/db/repositories/companies.repository", () => ({
  companiesRepository: companyRepo,
}));

import * as companies from "../../app/api/companies/route";
import * as whatsNewSummary from "../../app/api/whats-new/summary/route";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", touched.llmFetch);
});

describe("ar-Tfi: the admin POST handlers are gone", () => {
  it("neither route module exports POST; both still export GET", () => {
    expect((companies as Record<string, unknown>)["POST"]).toBeUndefined();
    expect((whatsNewSummary as Record<string, unknown>)["POST"]).toBeUndefined();
    expect(typeof companies.GET).toBe("function");
    expect(typeof whatsNewSummary.GET).toBe("function");
  });
});

describe("what's-new summary GET stays public", () => {
  it("serves a cached summary to an anonymous visitor without an auth lookup", async () => {
    touched.getCachedSummary.mockResolvedValue({
      period: "2026-01",
      content: "cached",
      generatedAt: new Date("2026-01-31T00:00:00Z"),
      metadata: {},
    });
    const res = await whatsNewSummary.GET(new NextRequest("http://localhost/api/whats-new/summary"));
    expect(res.status).toBe(200);
    expect((await res.json()).summary.content).toBe("cached");
    expect(clerk.auth).not.toHaveBeenCalled();
    expect(touched.generateMonthlySummary).not.toHaveBeenCalled();
  });

  // Generation spends LLM credits; only the monthly cron and the script start it.
  it("serves the latest stored summary on a cache miss without generating", async () => {
    touched.getCachedSummary.mockResolvedValue(null);
    touched.getLatestSummary.mockResolvedValue({
      period: "2025-12",
      content: "previous month",
      generatedAt: new Date("2025-12-31T00:00:00Z"),
      metadata: {},
    });
    const res = await whatsNewSummary.GET(new NextRequest("http://localhost/api/whats-new/summary"));
    expect(touched.generateMonthlySummary).not.toHaveBeenCalled();
    expect(touched.llmFetch).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect((await res.json()).summary.period).toBe("2025-12");
  });

  it("returns 404 when nothing is stored, without generating", async () => {
    touched.getCachedSummary.mockResolvedValue(null);
    touched.getLatestSummary.mockResolvedValue(null);
    const res = await whatsNewSummary.GET(new NextRequest("http://localhost/api/whats-new/summary"));
    expect(touched.generateMonthlySummary).not.toHaveBeenCalled();
    expect(touched.llmFetch).not.toHaveBeenCalled();
    expect(res.status).toBe(404);
    expect(clerk.auth).not.toHaveBeenCalled();
  });

  // An explicit period must not fall back to another month's summary.
  it("returns 404 for an explicit period with no stored summary, without falling back", async () => {
    touched.getCachedSummary.mockResolvedValue(null);
    touched.getLatestSummary.mockResolvedValue({
      period: "2025-12",
      content: "other month",
      generatedAt: new Date("2025-12-31T00:00:00Z"),
      metadata: {},
    });
    const res = await whatsNewSummary.GET(
      new NextRequest("http://localhost/api/whats-new/summary?period=2026-02")
    );
    expect(res.status).toBe(404);
    expect(touched.getLatestSummary).not.toHaveBeenCalled();
    expect(touched.generateMonthlySummary).not.toHaveBeenCalled();
    expect(touched.llmFetch).not.toHaveBeenCalled();
  });
});

describe("company list GET stays public", () => {
  const company = (name: string, slug: string) => ({
    id: `id-${slug}`,
    slug,
    name,
    description: [{ children: [{ text: `${name} makes tools` }] }],
    website: `https://${slug}.example`,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
  });

  it("returns the list with no auth lookup", async () => {
    const res = await companies.GET(new NextRequest("http://localhost/api/companies"));
    expect(res.status).toBe(200);
    expect(companyRepo.findAll).toHaveBeenCalledTimes(1);
    expect(clerk.auth).not.toHaveBeenCalled();
  });

  it("sorts by name, flattens rich-text descriptions and pages the result", async () => {
    companyRepo.findAll.mockResolvedValueOnce([company("Zeta", "zeta"), company("Acme", "acme"), company("Mid", "mid")]);
    const res = await companies.GET(new NextRequest("http://localhost/api/companies?limit=2&page=1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ total: 3, page: 1, totalPages: 2, hasMore: true, _source: "database" });
    expect(body.companies.map((c: { slug: string }) => c.slug)).toEqual(["acme", "mid"]);
    expect(body.companies[0].description).toBe("Acme makes tools");
  });

  it("routes ?search= and ?size= to their repository reads", async () => {
    await companies.GET(new NextRequest("http://localhost/api/companies?search=acme"));
    expect(companyRepo.search).toHaveBeenCalledWith("acme");
    await companies.GET(new NextRequest("http://localhost/api/companies?size=startup"));
    expect(companyRepo.findBySize).toHaveBeenCalledWith("startup");
  });

  it("answers 503 when the database is unavailable", async () => {
    touched.getDb.mockReturnValueOnce(null as never);
    const res = await companies.GET(new NextRequest("http://localhost/api/companies"));
    expect(res.status).toBe(503);
    expect(companyRepo.findAll).not.toHaveBeenCalled();
  });
});
