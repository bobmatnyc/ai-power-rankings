import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #191: the signed URL table — 308 rows, noindex rows and the held rows.
 *
 * Why: the owner signed the table (D89). Every shipped 308 row must answer one
 *   308 to its destination, every noindex row must carry robots noindex and
 *   leave the sitemap, and a row whose destination page is missing must not move.
 * What: table-driven over the committed path-only map `data/url-table-191.json`
 *   (never the private table): counts, the real middleware handler (Clerk's
 *   wrapper replaced by an identity function) for every 308 row with and
 *   without a #233 search key, the tool-page metadata for every noindex row,
 *   the sitemap, and the `/{lang}/contact` page.
 * Test: `npx vitest run tests/unit/url-table-191.test.ts`. No database, no network.
 */

const { findToolBySlug, findAll, getPublishedSlugs, listPeriods, permanentRedirect, redirect } =
  vi.hoisted(() => ({
    findToolBySlug: vi.fn(),
    findAll: vi.fn(),
    getPublishedSlugs: vi.fn(),
    listPeriods: vi.fn(),
    permanentRedirect: vi.fn(),
    redirect: vi.fn(),
  }));

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clerk/nextjs/server")>();
  // #368: the real middleware calls Clerk's wrapper only for needsClerk() paths.
  const { fakeClerkMiddleware } = await import("./helpers/clerk-middleware-harness");
  return { ...actual, clerkMiddleware: fakeClerkMiddleware };
});
vi.mock("../../lib/tools/tool-page-request", () => ({ findToolBySlug }));
vi.mock("../../lib/services/whats-new-summary.service", () => ({ listPeriods }));
// #181: the sitemap also reads stored weekly digests; this suite stores none.
vi.mock("../../lib/services/weekly-digest.repository", () => ({ listDigestWeeks: async () => [] }));
vi.mock("../../lib/db/repositories/news", () => ({ newsRepository: { getPublishedSlugs } }));
vi.mock("../../lib/db/repositories/tools.repository", () => ({ toolsRepository: { findAll } }));
vi.mock("next/navigation", () => ({ permanentRedirect, redirect }));

import rawRows from "../../data/url-table-191.json";
import { locales } from "../../i18n/config";
import { readModelLifecycle } from "../../scripts/load-model-seeds";
import { MODEL_REDIRECT_REPOINTS } from "../../lib/db/repositories/model-redirect-repoint";
import {
  URL_TABLE_ROWS,
  isPendingTarget,
  isTableRedirectSource,
  PENDING_TARGETS,
  resolveTableRedirect,
} from "../../lib/seo/url-table";
import { runMiddleware } from "./helpers/clerk-middleware-harness";

const anonymousAuth = vi.fn(async () => ({ userId: null, sessionId: null }));

async function run(path: string, method = "GET"): Promise<Response> {
  return runMiddleware(
    anonymousAuth,
    new NextRequest(`http://localhost${path}`, { method })
  );
}

function location(res: Response): string | null {
  const value = res.headers.get("location");
  return value ? value.replace(/^http:\/\/localhost/, "") : null;
}

function pathOf(url: string): string {
  return url.split("?")[0] ?? url;
}

const redirectRows = URL_TABLE_ROWS.filter((row) => row.action === "308");
const noindexRows = URL_TABLE_ROWS.filter((row) => row.action === "noindex");
const shipped = redirectRows.filter((row) => !isPendingTarget(row.destination));
const held = redirectRows.filter((row) => isPendingTarget(row.destination));
const isLocale = (segment: string) => (locales as readonly string[]).includes(segment);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_DISABLE_AUTH", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the committed map", () => {
  it("holds the signed table's 308 and noindex counts, path columns only", () => {
    // ar-Te2/T76: 268 signed rows plus the 10 locale rows of the Codex CLI merge.
    // #197 (D84): 311 - 10 = 301 noindex rows after the ten perplexity locale rows left the table (589 -> 579).
    // #488: plus the 10 locale rows of the ChatGPT Canvas merge (278 + 10).
    expect(redirectRows).toHaveLength(288);
    expect(noindexRows).toHaveLength(301);
    expect(URL_TABLE_ROWS).toHaveLength(288 + 301);
    for (const row of rawRows as object[]) {
      expect(Object.keys(row).sort()).toEqual(["action", "destination", "source"]);
    }
    expect(new Set(URL_TABLE_ROWS.map((row) => row.source)).size).toBe(URL_TABLE_ROWS.length);
  });

  it("ships every 308 row except those whose destination page is missing", () => {
    // D6e: released; the 60 rows of the six D58 aliases ship again (91 + 60, 177 - 60).
    // ar-Te2/T76: the 10 openai-codex-cli rows are released too (151 + 10, 127 - 10).
    // #191: the Insights hold is released (/en/insights is live), so the 20 /whats-new rows ship (161 + 20, 117 - 20).
    // #488: the 10 chatgpt-canvas rows ship at once (181 + 10); none is held.
    // #196: the 97 coding-harnesses rows are released (191 + 97, 97 - 97): every row ships, none is held.
    expect(shipped).toHaveLength(288);
    expect(held).toHaveLength(0);
    const perMajor = /^\/[a-z]{2}\/tools\/(claude-opus-4|claude-sonnet-4|kimi-2|deepseek-base)$/;
    expect(shipped.filter((row) => perMajor.test(row.destination))).toHaveLength(60);
    expect(held.filter((row) => perMajor.test(row.destination))).toHaveLength(0);
    // #191: the 20 /whats-new rows ship now that /en/insights is live (#198).
    expect(shipped.filter((row) => row.destination === "/en/insights")).toHaveLength(20);
    expect(held.filter((row) => row.destination === "/en/insights")).toHaveLength(0);
    expect(shipped.length + held.length).toBe(redirectRows.length);
  });

  it("ships the 10 openai-codex-cli rows as 308 to openai-codex after the Codex merge", async () => {
    const cliRows = redirectRows.filter((row) => /^\/[a-z]{2}\/tools\/openai-codex-cli$/.test(row.source));
    expect(cliRows).toHaveLength(10);
    const sources = new Set(redirectRows.map((row) => row.source));
    const noindexSources = new Set(noindexRows.map((row) => row.source));
    for (const row of cliRows) {
      const locale = row.source.split("/")[1];
      const target = `/${locale}/tools/openai-codex`;
      expect(row.destination).toBe(target);
      expect(shipped).toContain(row);
      expect(resolveTableRedirect(row.source)).toBe(target);
      const res = await run(row.source);
      expect(res.status).toBe(308);
      expect(location(res)).toBe(target);
      // No chain and no noindexed landing: the target is neither a 308 source nor a noindex row.
      expect(sources.has(target), target).toBe(false);
      expect(resolveTableRedirect(target), target).toBeNull();
      expect(noindexSources.has(target), target).toBe(false);
    }
  });

  // #488: owner ruling (a) merges ChatGPT Canvas into ChatGPT; every locale 308s to its own ChatGPT page.
  it("ships one chatgpt-canvas row per locale as a single 308 to that locale's chatgpt page", async () => {
    const canvasRows = redirectRows.filter((row) => /^\/[a-z]{2}\/tools\/chatgpt-canvas$/.test(row.source));
    expect(canvasRows.map((row) => row.source.split("/")[1]).sort()).toEqual([...locales].sort());
    const sources = new Set(redirectRows.map((row) => row.source));
    const noindexSources = new Set(noindexRows.map((row) => row.source));
    for (const row of canvasRows) {
      const locale = row.source.split("/")[1];
      const target = `/${locale}/tools/chatgpt`;
      expect(row.destination).toBe(target);
      expect(shipped).toContain(row);
      expect(resolveTableRedirect(row.source)).toBe(target);
      const res = await run(row.source);
      expect(res.status).toBe(308);
      expect(location(res)).toBe(target);
      // No chain and no noindexed landing: the target is neither a 308 source nor a noindex row.
      expect(sources.has(target), target).toBe(false);
      expect(resolveTableRedirect(target), target).toBeNull();
      expect(noindexSources.has(target), target).toBe(false);
    }
    // The unprefixed form takes the Q-A85-1 rule to the English page in one hop.
    expect(resolveTableRedirect("/tools/chatgpt-canvas")).toBe("/en/tools/chatgpt");
  });

  it("covers the 17 non-locale rows (Q-A85-1) by the pattern rule, not literal rows", () => {
    const patternRows = redirectRows.filter((row) => !isLocale(row.source.split("/")[1] ?? ""));
    expect(patternRows).toHaveLength(17);
  });
});

describe("the released /whats-new rows (#191)", () => {
  const whatsNewSources = locales.flatMap((locale) => [`/${locale}/whats-new`, `/${locale}/whats-new/recent`]);

  it("are exactly the 20 rows aimed at /en/insights, and /en/insights is no source", () => {
    expect(whatsNewSources).toHaveLength(20);
    expect(redirectRows.filter((row) => row.destination === "/en/insights").map((row) => row.source).sort()).toEqual(
      [...whatsNewSources].sort()
    );
    expect(redirectRows.some((row) => row.source === "/en/insights")).toBe(false);
  });

  it.each(whatsNewSources)("%s answers one 308 to /en/insights through the middleware", async (source) => {
    const res = await run(source);
    expect(res.status).toBe(308);
    expect(location(res)).toBe("/en/insights");
    expect(resolveTableRedirect("/en/insights")).toBeNull();
  });

  it("releases the coding-harnesses rows (#196): 97 sources 308 to the board, query string included", async () => {
    const harnessRows = redirectRows.filter((row) => pathOf(row.destination) === "/en/rankings/coding-harnesses");
    expect(harnessRows).toHaveLength(97);
    expect(harnessRows.filter((row) => row.destination.includes("?category="))).not.toHaveLength(0);
    for (const row of harnessRows) {
      expect(isPendingTarget(row.destination), row.source).toBe(false);
      expect(resolveTableRedirect(pathOf(row.source)), row.source).toBe(row.destination);
      // A non-locale prefix source resolves through the pattern rule, not the literal map.
      if (isLocale(row.source.split("/")[1] ?? "")) expect(isTableRedirectSource(pathOf(row.source)), row.source).toBe(true);
    }
    const res = await run("/en/best-ai-code-editors");
    expect(res.status).toBe(308);
    expect(location(res)).toBe("/en/rankings/coding-harnesses?category=code-editor");
  });

  it("leaves /en/rankings/coding-harnesses and /en/insights as pages, not sources (#196)", async () => {
    for (const path of ["/en/rankings/coding-harnesses", "/en/insights"]) {
      expect(resolveTableRedirect(path), path).toBeNull();
      expect(isTableRedirectSource(path), path).toBe(false);
    }
    expect(location(await run("/en/rankings/coding-harnesses"))).toBeNull();
  });

  it("no 308 destination is itself a 308 source: no chain, no loop", () => {
    const sources = new Set(redirectRows.map((row) => pathOf(row.source)));
    for (const row of redirectRows) {
      const target = pathOf(row.destination);
      expect(sources.has(target), `${row.source} -> ${row.destination}`).toBe(false);
      expect(resolveTableRedirect(target), `${row.source} -> ${row.destination}`).toBeNull();
    }
  });

  // The hold mechanism stays usable with no live held row: one PENDING_TARGETS entry restores it.
  it("holds a row again when one PENDING_TARGETS entry names its destination (#196)", () => {
    const [row] = redirectRows.filter((r) => pathOf(r.destination) === "/en/rankings/coding-harnesses");
    expect(isPendingTarget(row!.destination)).toBe(false);
    const entry = /^\/en\/rankings\/coding-harnesses$/;
    (PENDING_TARGETS as RegExp[]).push(entry);
    try {
      expect(isPendingTarget(row!.destination)).toBe(true);
      expect(isPendingTarget("/en/insights")).toBe(false);
    } finally {
      (PENDING_TARGETS as RegExp[]).splice(PENDING_TARGETS.indexOf(entry), 1);
    }
    expect(PENDING_TARGETS).toHaveLength(0);
    expect(isPendingTarget(row!.destination)).toBe(false);
  });
});

describe("middleware answers every shipped 308 row", () => {
  it.each(shipped.map((row) => [row.source, row.destination]))(
    "%s -> one 308 to %s",
    async (source, destination) => {
      const res = await run(source);
      expect(res.status).toBe(308);
      expect(location(res)).toBe(destination);
    }
  );

  it.each(shipped.map((row) => [row.source, row.destination]))(
    "%s with a #233 search key still takes one hop to %s",
    async (source, destination) => {
      const sep = source.includes("?") ? "&" : "?";
      const first = await run(`${source}${sep}q=sentinel&utm_source=x`);
      expect(first.status).toBe(308);
      expect(location(first)).toBe(destination);
      // The destination itself is not moved again, by the table or the strip.
      const second = await run(destination);
      expect(second.status).toBe(200);
      expect(location(second)).toBeNull();
    }
  );

  it("a held list is empty: no row is served as before (#196)", () => {
    expect(held.map((row) => row.source)).toEqual([]);
  });

  // #196: the source's query is dropped and the destination's own query kept, in one hop.
  it("answers a released harness source carrying a search key with one 308 to the listed target", async () => {
    const res = await run("/de/best-ai-code-editors?q=sentinel&sort=score");
    expect(res.status).toBe(308);
    expect(location(res)).toBe("/en/rankings/coding-harnesses?category=code-editor");
  });

  it("answers HEAD and leaves POST alone", async () => {
    expect((await run("/de/tools/clawdbot", "HEAD")).status).toBe(308);
    expect((await run("/de/tools/clawdbot", "POST")).status).toBe(200);
  });

  // ar-Tfi: the protected admin and dashboard pages are gone; /api/data and /api/ai stay protected.
  it.each(["/%61%70%69/%64%61%74%61/articles", "/%61%70%69/%61%69/analyze-news", "/%61%70%69/%61%64%6d%69%6e/news"])(
    "keeps the sign-in or 401 answer for protected %s (#228)",
    async (path) => {
      const res = await run(path);
      expect(location(res) ?? "").not.toMatch(/^\/en\//);
      expect(anonymousAuth).toHaveBeenCalledTimes(1);
    }
  );

  it("treats a trailing slash like the bare path", async () => {
    expect(location(await run("/en/tools/moltbot/"))).toBe("/en/tools/openclaw");
  });
});

describe("rows and routes the table leaves alone", () => {
  it.each([
    "/", // Q-A85-4: the root redirect is untouched
    "/de/news/some-article", // Q-A85-2: localised news URLs stay
    "/en/rankings?category=other", // Q-A85-5
    "/en/rankings?category=code-editor",
    "/en/tools/cline",
    "/sign-in/factor-one",
    "/api/tools/cline",
    "/data/rankings.json",
    "/_vercel/insights/view",
    "/.well-known/security.txt",
  ])("%s is not a table redirect", (path) => {
    expect(resolveTableRedirect(pathOf(path))).toBeNull();
  });

  it("never applies the pattern rule to a top-level app/ or public/ entry", () => {
    const root = join(__dirname, "..", "..");
    const appRoutes = readdirSync(join(root, "app")).filter(
      (name) => !name.startsWith("[") && statSync(join(root, "app", name)).isDirectory()
    );
    const publicEntries = readdirSync(join(root, "public"));
    for (const name of [...appRoutes, ...publicEntries]) {
      expect(resolveTableRedirect(`/${name}/x`), name).toBeNull();
    }
  });
});

describe("noindex rows", () => {
  it.each(noindexRows.map((row) => [row.source]))("%s carries robots noindex", async (source) => {
    const [, lang, , slug] = source.split("/");
    findToolBySlug.mockResolvedValue({ id: "1", slug, name: slug, category: "other", status: "active", info: {} });
    const { generateToolMetadata } = await import("../../app/[lang]/tools/[slug]/metadata");
    const metadata = await generateToolMetadata(slug as string, lang as string);
    expect(metadata.robots).toMatchObject({ index: false });
  });

  it("leaves a keep tool indexable", async () => {
    findToolBySlug.mockResolvedValue({ id: "1", slug: "cline", name: "Cline", category: "other", status: "active", info: {} });
    const { generateToolMetadata } = await import("../../app/[lang]/tools/[slug]/metadata");
    expect((await generateToolMetadata("cline", "en")).robots).toMatchObject({ index: true });
  });

  // D91: an inactive row (a family row before 0019) is noindex; active and redirect rows
  // keep the index they had, so a retired row stays indexed until its 308 ships.
  // D58: a deprecated (archived) row is noindex, like an inactive one.
  it.each([
    ["claude-opus", "inactive", false],
    ["glm", "active", true],
    ["opus-4-6", "redirect", true],
    ["legacy-tool", "deprecated", false],
  ])("a %s row with status %s is indexable: %s", async (slug, status, indexable) => {
    findToolBySlug.mockResolvedValue({ id: "1", slug, name: slug, category: "other", status, info: {} });
    const { generateToolMetadata } = await import("../../app/[lang]/tools/[slug]/metadata");
    expect((await generateToolMetadata(slug, "en")).robots).toMatchObject({ index: indexable });
  });
});

// D58: an archived model page stays served, out of the index like an inactive one, with no hreflang alternates.
describe("deprecated tool pages (D58)", () => {
  it("an archived model row gets the same robots as an inactive one and no alternates", async () => {
    findToolBySlug.mockResolvedValue({ id: "1", slug: "grok-4-5", name: "Grok 4.5", category: "other", status: "deprecated", info: {} });
    const { generateToolMetadata } = await import("../../app/[lang]/tools/[slug]/metadata");
    const metadata = await generateToolMetadata("grok-4-5", "de");
    findToolBySlug.mockResolvedValue({ id: "2", slug: "grok-4-5", name: "Grok 4.5", category: "other", status: "inactive", info: {} });
    const inactive = await generateToolMetadata("grok-4-5", "de");
    expect(metadata.robots).toMatchObject({ index: false });
    expect(metadata.robots).toEqual(inactive.robots);
    expect(metadata.alternates?.languages).toBeUndefined();
  });
});

// D58: every model alias in the DB re-point list 308s to the same target in every locale, and
// that target is the active lifecycle row of the alias's tier and major.
describe("model alias re-point (D58)", () => {
  const lifecycle = readModelLifecycle((file) => readFileSync(file, "utf8"));

  // D6e: released, so the title holds; the walk asserts the resolved 308, not only the table row.
  it.each(MODEL_REDIRECT_REPOINTS.map((p) => [p.alias, p.to] as const))("%s 308s to %s in every locale", (alias, to) => {
    const rows = redirectRows.filter((row) => row.source.replace(/^\/[a-z-]+/, "") === `/tools/${alias}`);
    expect(rows.map((row) => row.source.split("/")[1]).sort()).toEqual([...locales].sort());
    for (const row of rows) {
      expect(row.destination).toBe(`/${row.source.split("/")[1]}/tools/${to}`);
      expect(resolveTableRedirect(row.source), row.source).toBe(row.destination);
    }
    expect(lifecycle.rows.find((r) => r.slug === to)?.targetStatus).toBe("active");
  });

  it("the URL table and the DB re-point list name the same target for every alias", () => {
    const tableTarget = (alias: string) =>
      redirectRows.find((row) => row.source === `/en/tools/${alias}`)?.destination.replace(/^\/en\/tools\//, "");
    for (const pair of MODEL_REDIRECT_REPOINTS) expect(tableTarget(pair.alias), pair.alias).toBe(pair.to);
  });
});

describe("sitemap", () => {
  it("drops noindex tools and shipped 308 sources, keeps the rest", async () => {
    findAll.mockResolvedValue([
      // D6e: released, so an active opus-4-6 row leaves the sitemap as a shipped 308 source.
      ...["cline", "stripe", "ollama", "clawdbot", "glm-5-0", "opus-4-6", "perplexity"].map((slug) => ({ slug, status: "active" })),
    ]);
    getPublishedSlugs.mockResolvedValue([]);
    listPeriods.mockResolvedValue([]);
    const { buildSitemapEntries } = await import("../../lib/sitemap");
    const paths = new Set(
      (await buildSitemapEntries("https://aipowerranking.com")).map((e) => new URL(e.url).pathname)
    );
    for (const locale of locales) {
      expect(paths.has(`/${locale}/tools/cline`)).toBe(true);
      // #197 (D84): perplexity is an active tool with no table row, so it stays in the sitemap.
      expect(paths.has(`/${locale}/tools/perplexity`)).toBe(true);
      expect(paths.has(`/${locale}/tools/stripe`)).toBe(false);
      expect(paths.has(`/${locale}/tools/ollama`)).toBe(false);
      expect(paths.has(`/${locale}/tools/clawdbot`)).toBe(false);
      // #197: released, so the retired slug leaves the sitemap like any shipped source.
      expect(paths.has(`/${locale}/tools/glm-5-0`)).toBe(false);
      expect(paths.has(`/${locale}/tools/opus-4-6`)).toBe(false);
    }
    for (const row of noindexRows) expect(paths.has(row.source)).toBe(false);
    for (const row of shipped) expect(paths.has(pathOf(row.source))).toBe(false);
  });
});

describe("sitemap after the /whats-new release (#191)", () => {
  it("lists /en/insights and none of the 20 /whats-new sources", async () => {
    vi.stubEnv("INSIGHTS_PREVIEW", "true");
    findAll.mockResolvedValue([]);
    getPublishedSlugs.mockResolvedValue([]);
    listPeriods.mockResolvedValue([]);
    const { buildSitemapEntries } = await import("../../lib/sitemap");
    const paths = new Set(
      (await buildSitemapEntries("https://aipowerranking.com")).map((e) => new URL(e.url).pathname)
    );
    expect(paths.has("/en/insights")).toBe(true);
    for (const locale of locales) {
      expect(paths.has(`/${locale}/whats-new`), locale).toBe(false);
      expect(paths.has(`/${locale}/whats-new/recent`), locale).toBe(false);
    }
  });
});

describe("/{lang}/contact (Q-A85-4)", () => {
  it("redirects permanently to /{lang}/contact/default", async () => {
    const { default: ContactRedirect } = await import("../../app/[lang]/contact/page");
    await ContactRedirect({ params: Promise.resolve({ lang: "de" }) });
    expect(permanentRedirect).toHaveBeenCalledWith("/de/contact/default");
    expect(redirect).not.toHaveBeenCalled();
  });
});
