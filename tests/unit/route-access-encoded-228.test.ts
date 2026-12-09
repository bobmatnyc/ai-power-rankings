import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "../../middleware";
import { type RouteAccess, routeAccess } from "../../lib/route-access";
import { runMiddleware } from "./helpers/clerk-middleware-harness";

/**
 * Percent-encoded path classification for #228.
 *
 * Why: `routeAccess()` matched the raw pathname, which keeps percent escapes,
 * so `/en/%61dmin` classed `default` and skipped the protected branch. Only
 * Next's router refusing the encoded segment kept it from serving admin.
 * What: Classifies encoded paths and drives the real middleware handler with
 * an anonymous session. A path is protected when its raw OR once-decoded form
 * is protected; it is decoded exactly once; a malformed escape falls back to
 * the raw form without throwing. Each block names the wrong implementation it
 * rejects. ar-Tfi: the admin and dashboard pages and `/api/admin` were
 * removed, so the protected cases use `/api/data` and `/api/ai`, the
 * remaining protected prefixes, and no protected page is left to redirect.
 * Test: `npx vitest run tests/unit/route-access-encoded-228.test.ts`.
 */

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clerk/nextjs/server")>();
  // #368: the real middleware calls Clerk's wrapper only for needsClerk() paths.
  const { fakeClerkMiddleware } = await import("./helpers/clerk-middleware-harness");
  return { ...actual, clerkMiddleware: fakeClerkMiddleware };
});

const anonymousAuth = vi.fn(async () => ({ userId: null, sessionId: null }));

function classify(path: string): RouteAccess {
  return routeAccess(new NextRequest(`http://localhost${path}`));
}

async function run(path: string): Promise<Response> {
  return runMiddleware(anonymousAuth, new NextRequest(`http://localhost${path}`));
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

/** Encoded protected API paths: an anonymous request must get 401. */
const ENCODED_API: string[] = [
  "/api/%64ata/x", // one encoded character
  "/api/%64ata/db-status",
  "/api/%61i/analyze-news",
  "/%61%70%69/%64%61%74%61/articles", // every character of /api/data encoded
  "/api/%64%41%74%41", // mixed-case hex, decodes to /api/dAtA
  "/api/data%2Farticles", // encoded slash
  "/api/data%zz", // malformed escape; the raw form is protected
];

describe("#228: encoded protected paths classify as protected", () => {
  // Rejects classifying only the raw form (the pre-#228 behaviour).
  it.each(ENCODED_API)("classes %s as protected", (path) => {
    expect(classify(path)).toBe("protected");
  });

  it.each(ENCODED_API)("refuses anonymous GET %s with 401 after an auth lookup", async (path) => {
    const res = await run(path);
    expect(anonymousAuth).toHaveBeenCalledTimes(1);
    expect(passedThrough(res)).toBe(false);
    expect(res.status).toBe(401);
  });

  it.each(["/api/%64ata/x", "/%61pi/data/x", "/api/%2564ata/x"])("runs the middleware for %s", (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `http://localhost${path}` })).toBe(true);
  });
});

describe("#228: a double-encoded path is decoded once, as Next's router does", () => {
  // `/api/%2564ata/x` decodes once to `/api/%64ata/x`, which names no route, so it
  // stays `default`. A recursive decoder reaches `/api/data/x` and fails here.
  it.each(["/api/%2564ata/x", "/api/%2561i/x"])("classes %s as default", (path) => {
    expect(classify(path)).toBe("default");
  });

  it("runs the auth lookup for /api/%2564ata/x and never treats it as public", async () => {
    const res = await run("/api/%2564ata/x");
    expect(anonymousAuth).toHaveBeenCalledTimes(1);
    expect(passedThrough(res)).toBe(true);
  });
});

describe("#228: a malformed escape never throws", () => {
  // Rejects a decoder that lets decodeURIComponent's URIError escape.
  it.each([
    ["/en/%E0%A4%A", "default"],
    ["/en/%", "default"],
    ["/api/data%E0%A4%A", "protected"],
    ["/api/data%zz", "protected"],
    // The whole-path decode fails, so only the raw form is classified; Next's
    // router falls back to the raw form too and resolves no data route.
    ["/api/%64ata%E0%A4%A", "default"],
  ] as const)("classes %s as %s without throwing", async (path, access) => {
    expect(() => classify(path)).not.toThrow();
    expect(classify(path)).toBe(access);
    await expect(run(path)).resolves.toBeInstanceOf(Response);
  });
});

describe("#228: public paths stay public; decoding never widens public access", () => {
  it.each(["/api/cron/daily-news", "/api/cron/monthly-rankings", "/api/cron/%64aily-news", "/en/news"])(
    "passes %s through without an auth lookup",
    async (path) => {
      expect(classify(path)).toBe("public");
      const res = await run(path);
      expect(passedThrough(res)).toBe(true);
      expect(anonymousAuth).not.toHaveBeenCalled();
    }
  );

  // An encoded public path is only public when its raw form is.
  it.each(["/en/%6eews", "/api/%63ron/daily-news"])("classes %s as default, not public", (path) => {
    expect(classify(path)).toBe("default");
  });

  it("keeps a raw-protected path protected when its decoded form names a public route", () => {
    expect(classify("/api/data%2F..%2Fcron")).toBe("protected");
  });
});
