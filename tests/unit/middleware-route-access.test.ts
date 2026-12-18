import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "../../middleware";
import { runMiddleware } from "./helpers/clerk-middleware-harness";

/**
 * Route-access tests for `middleware.ts`.
 *
 * Why: Unanchored public patterns such as `/(.*)/tools(.*)` were evaluated
 * before the protected list, so admin API paths and dashboard pages skipped
 * authentication. The handler tests alone cannot show the middleware runs at
 * all for a path; that is decided by `config.matcher`.
 * What: Checks the real exported `config.matcher` with Next's
 * `unstable_doesMiddlewareMatch`, then runs the real middleware handler
 * (Clerk's wrapper is replaced by an identity function; `createRouteMatcher`
 * is Clerk's own) against an anonymous session. Protected paths must call
 * `auth()` and be refused with 401. Public paths must pass through without an
 * auth lookup. ar-Tfi: the admin and dashboard pages and `/api/admin` were
 * removed; `/api/data` and `/api/ai` are the remaining protected prefixes, and
 * the removed pages are no longer sent to sign-in.
 * Test: `npx vitest run tests/unit/middleware-route-access.test.ts`.
 */

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clerk/nextjs/server")>();
  // #368: the real middleware calls Clerk's wrapper only for needsClerk() paths.
  const { fakeClerkMiddleware } = await import("./helpers/clerk-middleware-harness");
  return { ...actual, clerkMiddleware: fakeClerkMiddleware };
});

const anonymousAuth = vi.fn(async () => ({ userId: null, sessionId: null }));

async function run(path: string, method = "GET"): Promise<Response> {
  return runMiddleware(
    anonymousAuth,
    new NextRequest(`http://localhost${path}`, { method })
  );
}

function passedThrough(res: Response): boolean {
  return res.headers.get("x-middleware-next") === "1";
}

beforeEach(() => {
  anonymousAuth.mockClear();
  vi.stubEnv("NEXT_PUBLIC_DISABLE_AUTH", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("middleware: config.matcher decides which paths run the middleware", () => {
  it.each([
    "/api/data/db-status",
    "/api/data/db-status.json",
    "/api/data/x.png",
    "/api/data",
    "/API/data/db-status",
    "/en/sign-in/factor-one",
    "/api/ai/analyze-news",
    "/api/user/preferences",
  ])("runs the middleware for %s", (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `http://localhost${path}` })).toBe(true);
  });

  // Shows the matcher check can fail: static assets and Next internals skip it.
  // ar-Tfi: the static-asset controls of the removed middleware-matcher-protected-trees test.
  it.each([
    "/logo.png",
    "/favicon.ico",
    "/_next/static/chunks/main.js",
    "/_next/static/css/app.css",
    "/crown-of-technology.png",
    "/tool-icons/cursor.png",
    "/fonts/inter.woff2",
  ])(
    "skips the middleware for %s",
    (path) => {
      expect(unstable_doesMiddlewareMatch({ config, url: `http://localhost${path}` })).toBe(false);
    }
  );
});

describe("middleware: protected routes win over public patterns", () => {
  it.each([
    ["GET", "/api/data/db-status"],
    ["POST", "/api/data/articles"],
    ["PUT", "/api/data/articles"],
    ["GET", "/api/data/db-status.json"],
    ["GET", "/api/data/x.png"],
    ["GET", "/api/data"],
    ["GET", "/API/data/db-status"],
    ["GET", "/api/data/articles"],
    ["POST", "/api/ai/analyze-news"],
  ])("refuses anonymous %s %s with 401", async (method, path) => {
    const res = await run(path, method);
    expect(anonymousAuth).toHaveBeenCalledTimes(1);
    expect(passedThrough(res)).toBe(false);
    expect(res.status).toBe(401);
  });

});

// ar-Tfi: the site admin is removed. Its old page paths reach Next's router
// (and 404 there); the middleware no longer sends them to sign-in.
describe("middleware: removed admin and dashboard pages are not routed to sign-in", () => {
  it.each(["/en/admin", "/en/admin/news", "/de/admin/state-of-ai", "/en/dashboard", "/en/dashboard/tools"])(
    "passes anonymous %s through with no sign-in redirect and no auth lookup",
    async (path) => {
      const res = await run(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
      expect(passedThrough(res)).toBe(true);
      expect(anonymousAuth).not.toHaveBeenCalled();
    }
  );
});

describe("middleware: public pages and APIs stay anonymous", () => {
  // #487: / now redirects to /en in middleware, still without an auth lookup.
  it("redirects / to /en without an auth lookup", async () => {
    const res = await run("/");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost/en");
    expect(anonymousAuth).not.toHaveBeenCalled();
  });

  it.each([
    "/en/tools",
    "/de/tools/cursor",
    "/en/rankings",
    "/en/news",
    "/en/news/some-article",
    "/en/news/rss.xml",
    "/ja/about",
    "/en/methodology",
    "/en/trending",
    "/en/privacy",
    "/en/terms",
    // #191: /en/contact is a table 308 source (tests/unit/url-table-191.test.ts).
    "/de/contact",
    "/en/contact/default",
    "/en/sign-in",
    "/en/sign-up",
    "/en/sign-in/factor-one",
    "/sign-in",
    "/api/news",
    "/api/news/recent",
    "/api/rankings",
    "/api/rankings/current",
    // ai-T25: the semantic API is a public read, like /api/rankings.
    "/api/semantic",
    "/api/semantic/v1",
    "/api/semantic/v1/changes",
    "/api/tools",
    "/api/tools/cursor/json",
    "/api/whats-new/summary",
    "/api/og",
    "/api/health",
    "/api/public/health-check",
    "/api/cron/daily-news",
  ])("passes %s through without an auth lookup", async (path) => {
    const res = await run(path);
    expect(passedThrough(res)).toBe(true);
    expect(anonymousAuth).not.toHaveBeenCalled();
  });

  it.each([
    "/en",
    "/en/insights", // #191: /en/whats-new now 308s, so the live Insights hub stands in
    "/sitemap.xml",
    "/robots.txt",
    // Middleware lets /api/companies through; only its public GET remains
    // (tests/unit/auth-hardening.test.ts).
    "/api/companies",
    "/api/state-of-ai/current",
  ])(
    "lets unlisted, unprotected path %s through for anonymous visitors",
    async (path) => {
      const res = await run(path);
      expect(passedThrough(res)).toBe(true);
    }
  );
});

describe("route-access: public patterns are anchored", () => {
  it.each([
    "/api/data/db-status",
    "/api/data/articles",
    "/api/data/sign-in",
    "/api/data",
    "/api/data/x.png",
    "/API/data/db-status",
    "/api/ai/analyze-news",
    "/api/ai/tools",
  ])("no public pattern matches %s", async (path) => {
    const { isPublicRoute, routeAccess } = await import("../../lib/route-access");
    const req = new NextRequest(`http://localhost${path}`);
    expect(isPublicRoute(req)).toBe(false);
    expect(routeAccess(req)).toBe("protected");
  });
});
