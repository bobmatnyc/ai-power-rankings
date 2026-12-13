import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clerk/nextjs/server")>();
  const { fakeClerkMiddleware } = await import("./helpers/clerk-middleware-harness");
  return { ...actual, clerkMiddleware: fakeClerkMiddleware };
});

import { locales } from "../../i18n/config";
import { UNMATCHED_PATH, localeNotFoundRewrite } from "../../lib/locale-not-found-rewrite";
import type { NewsArticleDetail } from "../../lib/news-article";
import { runMiddleware } from "./helpers/clerk-middleware-harness";

const anonymousAuth = vi.fn(async () => ({ userId: null, sessionId: null }));

/**
 * #443: every `/{lang}/` page said `<html lang="en">`.
 *
 * Why: `/fr/news/<slug>` rendered under the single `app/layout.tsx`, which had
 * no `[lang]` param and hard-coded `lang="en"`. Decision A makes
 * `app/[lang]/layout.tsx` a root layout, which needs `experimental.globalNotFound`
 * and a middleware 404 rewrite for a first segment that is not a locale.
 * What: renders the real `[lang]` root layout around the real news article page
 * (`loadNewsArticle` stubbed) and around a plain child for every locale, and
 * checks `<html lang>`; checks `/design` and the global 404 keep `lang="en"`;
 * runs the real middleware for `/`, `/does-not-exist`, `/en/unknown` and
 * `/fr/news/does-not-exist` and checks each reaches a 404 page or, for `/`,
 * the `/en` redirect. The date half is `tests/unit/article-dates-443.test.tsx` (#446).
 * Test: `npx vitest run tests/unit/html-lang-443.test.tsx`. No database, no network.
 */

const loadNewsArticle = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("../../lib/news-article", () => ({ loadNewsArticle }));
vi.mock("../../components/news/news-detail-content", () => ({ default: () => null }));
vi.mock("../../components/layout/client-layout", () => ({
  ClientLayout: ({ children }: { children: ReactNode }) => <div data-client-layout>{children}</div>,
}));
vi.mock("../../components/analytics/GoogleAnalytics", () => ({ GoogleAnalytics: () => null }));
vi.mock("../../components/analytics/deferred-analytics", () => ({ DeferredAnalytics: () => null }));
vi.mock("@vercel/speed-insights/next", () => ({ SpeedInsights: () => null }));

const DETAIL: NewsArticleDetail = {
  article: {
    id: "a1",
    slug: "claude-code-is-accidentally-exposing-secrets-all-over-github",
    title: "Claude Code is exposing secrets",
    content: "Body text.",
    summary: "A summary.",
    published_date: "2026-09-01T12:00:00.000Z",
    source: "The Verge",
    source_url: "https://verge.example/a",
    tags: [],
    tool_mentions: [],
    created_at: "2026-09-01T12:00:00.000Z",
    updated_at: "2026-09-01T12:00:00.000Z",
  },
  tool: null,
  tools: [],
};

// The first import of the layout and page pulls in their whole tree; a cold import can outlast the 5 s default.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  vi.stubEnv("INSIGHTS_ARTICLE_TEMPLATE", "true");
  loadNewsArticle.mockReset().mockResolvedValue(DETAIL);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const htmlTag = (html: string) => html.match(/<html[^>]*>/)?.[0] ?? null;

/** `/{lang}/...` as Next.js composes it: the `[lang]` layout around `children`. */
async function renderUnderLangLayout(lang: string, children: ReactNode): Promise<string> {
  const { default: LanguageLayout } = await import("../../app/[lang]/layout");
  const tree = await LanguageLayout({ children, params: Promise.resolve({ lang }) });
  return renderToStaticMarkup(tree as ReactElement);
}

describe("<html lang> is the route locale (#443)", () => {
  it.each([...locales])("/%s/news/<slug>: <html lang> is the locale", async (lang) => {
    const { default: NewsArticlePage } = await import("../../app/[lang]/news/[slug]/page");
    const page = await NewsArticlePage({ params: Promise.resolve({ lang, slug: DETAIL.article.slug }) });
    expect(htmlTag(await renderUnderLangLayout(lang, page))).toBe(`<html lang="${lang}">`);
  });

  it.each([...locales])("/%s and every page under it: <html lang> is the locale", async (lang) => {
    expect(htmlTag(await renderUnderLangLayout(lang, <p />))).toBe(`<html lang="${lang}">`);
  });
});

describe("routes outside [lang] keep <html lang=\"en\"> (#443)", () => {
  it.each([
    ["design", async () => (await import("../../app/design/layout")).default({ children: <p /> })],
    ["global-not-found", async () => (await import("../../app/global-not-found")).default()],
  ] as Array<[string, () => Promise<ReactNode>]>)("%s", async (_name, render) => {
    expect(htmlTag(renderToStaticMarkup((await render()) as ReactElement))).toBe('<html lang="en">');
  });
});

describe("not-found paths still reach a 404 page; / still redirects (#443)", () => {
  const root = join(__dirname, "..", "..");
  const run = (path: string) => runMiddleware(anonymousAuth, new NextRequest(`http://localhost${path}`));

  it("/ answers the 307 to /en", async () => {
    const res = await run("/");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://localhost/en");
  });

  it("/does-not-exist is rewritten to a path no route matches, rendered by app/global-not-found.tsx", async () => {
    const res = await run("/does-not-exist");
    expect(new URL(res.headers.get("x-middleware-rewrite") ?? "http://x/").pathname).toBe(UNMATCHED_PATH);
    // The unmatched path's second segment is no `[lang]` child and `[lang]` has no catch-all, so it matches nothing.
    const langChildren = readdirSync(join(root, "app", "[lang]"));
    expect(langChildren).not.toContain(UNMATCHED_PATH.split("/")[2]);
    expect(langChildren.filter((name) => name.startsWith("[")), "a [lang] catch-all").toEqual([]);
    expect(existsSync(join(root, "app", "global-not-found.tsx"))).toBe(true);
    expect(readFileSync(join(root, "next.config.js"), "utf8")).toMatch(/^\s*globalNotFound: true,/m);
  });

  it.each(["/en/unknown", "/fr/news/does-not-exist"])("%s passes the middleware untouched, to Next.js routing", async (path) => {
    const res = await run(path);
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("/fr/news/does-not-exist has the [lang] not-found boundary under the fr root layout", () => {
    expect(existsSync(join(root, "app", "[lang]", "not-found.tsx"))).toBe(true);
  });
});

describe("localeNotFoundRewrite: a first segment that is not a locale gets the site 404 (#443)", () => {
  const rewriteOf = (path: string) =>
    localeNotFoundRewrite(new NextRequest(`http://localhost${path}`))?.headers.get("x-middleware-rewrite") ?? null;

  it.each(["/pricing", "/pricing/x", "/does-not-exist", "/EN", "/EN/news", "/xx/rankings"])("%s rewrites to the unmatched path", (path) => {
    expect(rewriteOf(path)).toBe(`http://localhost${UNMATCHED_PATH}`);
  });

  it.each([
    "/",
    ...locales.map((l) => `/${l}/news/some-article`),
    "/api/health",
    "/trpc/x",
    "/design",
    "/sign-in",
    "/sign-up/sso-callback",
    "/data/rankings",
    "/robots.txt",
    "/sitemap.xml",
    "/openapi.json",
    "/news_sitemap.xml/rankings",
    "/_vercel/speed-insights/vitals",
    "/__nextjs_original-stack-frame",
  ])("%s passes through", (path) => {
    expect(rewriteOf(path)).toBeNull();
  });
});

// Next's own title resolver. `server-only` is stubbed in the require cache: vi.mock does not reach a CJS require.
const serverOnlyPath = require.resolve("server-only");
(require.cache as Record<string, unknown>)[serverOnlyPath] = { id: serverOnlyPath, filename: serverOnlyPath, loaded: true, exports: {} };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { accumulateMetadata } = require("next/dist/lib/metadata/resolve-metadata") as {
  accumulateMetadata: (route: string, items: unknown[], pathname: string, ctx: object) => Promise<{ title: { absolute: string } | null }>;
};

type MetadataModule = { generateMetadata?: (props: unknown, parent: unknown) => unknown; metadata?: object };

/** The `<title>` Next.js resolves for `/{lang}/{segs}`: one metadata item per segment, then the page (#443). */
async function resolvedTitle(lang: string, segs: string[], page: MetadataModule): Promise<string> {
  const props = { params: Promise.resolve({ lang }), searchParams: Promise.resolve({}) };
  const item = (m: MetadataModule | null) =>
    !m ? [null, null] : m.generateMetadata ? [(parent: unknown) => m.generateMetadata!(props, parent), null] : [m.metadata ?? null, null];
  const layout = (await import("../../app/[lang]/layout")) as MetadataModule;
  // app/ (no root layout now), app/[lang], each deeper segment (none of the checked ones has a layout), the page.
  const items = [item(null), item(layout), ...segs.map(() => item(null)), item(page)];
  const path = `/${[lang, ...segs].join("/")}`;
  const md = await accumulateMetadata(path, items, path, { trailingSlash: false, isStaticMetadataRouteFile: false });
  return md.title?.absolute ?? "";
}

describe("page titles match main under the [lang] root layout (#443)", () => {
  it.each(["en", "fr", "ja"])("/%s home: its plain title takes the root template suffix, as under the old app/layout.tsx", async (lang) => {
    const page = (await import("../../app/[lang]/page")) as MetadataModule;
    const { getDictionary } = await import("../../i18n/get-dictionary");
    const dict = await getDictionary(lang as (typeof locales)[number]);
    expect(await resolvedTitle(lang, [], page)).toBe(`${dict.seo?.title || "AI Power Rankings"} | AI Power Rankings`);
  });

  it.each([
    ["en", "methodology"],
    ["ja", "about"],
  ])("/%s/%s: a deeper page keeps its own title, with no suffix added (none was on main)", async (lang, seg) => {
    const page = (await import(`../../app/[lang]/${seg}/page.tsx`)) as MetadataModule;
    const own = (await page.generateMetadata!({ params: Promise.resolve({ lang }) }, Promise.resolve({}))) as { title: string };
    expect(typeof own.title).toBe("string");
    expect(await resolvedTitle(lang, [seg], page)).toBe(own.title);
  });
});
