import type { ReactElement, ReactNode } from "react";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { isLocale, locales } from "../../i18n/config";
import { formatHeaderDate } from "../../lib/rankings/header";
import { URL_TABLE_ROWS, resolveHeldSourcePage } from "../../lib/seo/url-table";
import { runMiddleware } from "./helpers/clerk-middleware-harness";

/**
 * #340: a `[lang]` segment that is not a supported locale answers 404.
 *
 * Why: `/news_sitemap.xml/rankings` matched `app/[lang]/rankings` with
 * `lang = "news_sitemap.xml"`. The rankings grid passes `lang` to
 * `formatHeaderDate()`, whose `toLocaleDateString` throws a RangeError for a
 * value that is not a language tag, so the request answered 500.
 * What: runs the real `[lang]` layout. Next.js answers HTTP 404 for exactly
 * the error `notFound()` throws (digest `NEXT_HTTP_ERROR_FALLBACK;404`). An
 * unsupported segment must reject with it; every locale in `i18n/config.ts`
 * must render its children as before. #196: the #191 sources whose first
 * segment is not a locale (`/tech/best-ide-assistants`) 308 through the real
 * middleware, so none reaches the layout; no row is held now.
 * Test: `npx vitest run tests/unit/lang-segment-not-found-340.test.tsx`.
 */

const NOT_FOUND = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };

// `server-only` throws outside the react-server condition; the layout is a Server Component.
vi.mock("server-only", () => ({}));
vi.mock("../../components/layout/client-layout", () => ({
  ClientLayout: ({ lang, children }: { lang: string; children: ReactNode }) => (
    <div data-lang={lang}>{children}</div>
  ),
}));
vi.mock("../../components/analytics/GoogleAnalytics", () => ({ GoogleAnalytics: () => null }));
vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clerk/nextjs/server")>();
  // #368: the real middleware calls Clerk's wrapper only for needsClerk() paths.
  const { fakeClerkMiddleware } = await import("./helpers/clerk-middleware-harness");
  return { ...actual, clerkMiddleware: fakeClerkMiddleware };
});

async function renderLayout(lang: string, children: ReactNode = <p>page body</p>): Promise<ReactElement> {
  const { default: LanguageLayout } = await import("../../app/[lang]/layout");
  return LanguageLayout({ children, params: Promise.resolve({ lang }) });
}

describe("[lang] layout rejects a segment that is not a supported locale (#340)", () => {
  it.each(["news_sitemap.xml", "sitemap-index.xml", "sitemap.txt", "xx", "EN"])(
    "answers 404 for %s",
    async (lang) => {
      await expect(renderLayout(lang)).rejects.toMatchObject(NOT_FOUND);
    }
  );

  it.each([...locales])("renders the page for the supported locale %s", async (lang) => {
    const html = renderToStaticMarkup(await renderLayout(lang));
    expect(html).toContain(`data-lang="${lang}"`);
    expect(html).toContain("page body");
  });

  it("the rankings header date throws for such a segment, which is the 500 the guard prevents", () => {
    expect(() => formatHeaderDate("2026-10-21T00:00:00Z", "news_sitemap.xml", "long")).toThrow(RangeError);
  });
});

/** The path Next.js renders for `source` after the real middleware: its rewrite target, else itself. */
async function servedPath(source: string): Promise<{ status: number; location: string | null; path: string }> {
  const res = await runMiddleware(
    async () => ({ userId: null, sessionId: null }),
    new NextRequest(`http://localhost${source}`)
  );
  const rewrite = res.headers.get("x-middleware-rewrite");
  return {
    status: res.status,
    location: res.headers.get("location"),
    path: rewrite ? new URL(rewrite).pathname : source,
  };
}

// The signed table's 308 rows whose first segment is not a locale. #196: the harness hold is
// released, so none is held now and each 308s at its own URL before the layout can 404 it.
const nonLocaleRows = URL_TABLE_ROWS.filter(
  (row) => row.action === "308" && !isLocale(row.source.split("/")[1] ?? "")
);

describe("non-locale #191 sources redirect before the layout can 404 them (#340, #196)", () => {
  it("the table has such sources, and none is held", () => {
    expect(nonLocaleRows.length).toBeGreaterThan(0);
    expect(nonLocaleRows.filter((row) => resolveHeldSourcePage(row.source.split("?")[0] ?? row.source))).toEqual([]);
  });

  it.each(nonLocaleRows.map((row) => [row.source, row.destination]))("%s answers one 308 to %s", async (source, destination) => {
    const served = await servedPath(source);
    expect(served.status).toBe(308);
    expect(served.location).toBe(`http://localhost${destination}`);
  });
});
