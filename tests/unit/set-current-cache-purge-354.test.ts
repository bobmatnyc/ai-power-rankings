// The Next server's own first import: installs AsyncLocalStorage, which the work store below needs.
import "next/dist/server/node-environment-baseline";
import type { WorkStore } from "next/dist/server/app-render/work-async-storage.external";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { getImplicitTags } from "next/dist/server/lib/implicit-tags";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The shared rankings cache purge reaches every ranking page (#354).
 *
 * Why: the shared purge named `/rankings` and `/tools`, which match no page
 *   under `app/[lang]/`, and the rankings fetch carried no tag for
 *   `revalidateTag('rankings')` to reach. The admin set-current routes this
 *   file also covered were removed with the site admin (ar-Tfi).
 * What: without the `'/'` layout call, the purge still marks stale a tag that
 *   Next's own `getImplicitTags` gives the home, rankings and tool pages in
 *   every locale. #368: the rankings page reads the database with no fetch,
 *   so its page purge is the whole purge.
 * Test: `npx vitest run tests/unit/set-current-cache-purge-354.test.ts`.
 */

const db = vi.hoisted(() => ({ client: null as unknown }));
const fsSpy = vi.hoisted(() => ({ writeFileSync: vi.fn() }));
// #524: the board read goes through `unstable_cache`; pass it through.
const nextCache = vi.hoisted(() => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: <T,>(fn: T) => fn }));

vi.mock("next/cache", () => nextCache);
vi.mock("server-only", () => ({}));
vi.mock("../../lib/db/connection", () => ({ getDb: () => db.client }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: { ...actual, writeFileSync: fsSpy.writeFileSync }, writeFileSync: fsSpy.writeFileSync };
});

import { RankingListPage } from "../../app/[lang]/rankings/ranking-list-page";
import { locales } from "../../i18n/config";
import { invalidateRankingsCache, rankingsPagePaths } from "../../lib/cache/invalidation.service";
import { createFakeRankingsDb, rankingRow } from "../../lib/services/__fixtures__/fake-rankings-db";

beforeEach(() => {
  vi.restoreAllMocks();
  fsSpy.writeFileSync.mockClear();
  nextCache.revalidatePath.mockReset();
  nextCache.revalidateTag.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  db.client = createFakeRankingsDb({
    rankings: [
      rankingRow({ period: "2026-07", isCurrent: true, id: "current-row" }),
      rankingRow({ period: "2026-08", isCurrent: false, id: "draft-row-v2" }),
    ],
  }).client;
});

describe("invalidateRankingsCache paths (#354)", () => {
  /** Each ranking page's route and a URL under it; `<lang>` is filled per locale. */
  const pages = [
    { page: "/[lang]/page", url: "/<lang>" },
    { page: "/[lang]/rankings/page", url: "/<lang>/rankings" },
    { page: "/[lang]/rankings/[list]/page", url: "/<lang>/rankings/coding-agents" },
    { page: "/[lang]/tools/[slug]/page", url: "/<lang>/tools/cursor" },
  ];

  /**
   * The tags the purge's `revalidatePath` calls mark stale, other than the
   * `'/'` layout call. Each call is replayed through Next's own
   * `revalidatePath` in a work store, which collects the tags it computes.
   */
  async function purgedTags(): Promise<string[]> {
    const real = await vi.importActual<typeof import("next/cache")>("next/cache");
    const store = { route: "/api/admin/rankings", incrementalCache: {} } as unknown as WorkStore;
    workAsyncStorage.run(store, () => {
      for (const [path, type] of nextCache.revalidatePath.mock.calls) {
        if (path === "/" && type === "layout") continue;
        real.revalidatePath(path, type);
      }
    });
    return store.pendingRevalidatedTags ?? [];
  }

  it("purges a tag every ranking page carries in every locale, without the '/' layout call", async () => {
    const result = await invalidateRankingsCache();
    const purged = await purgedTags();

    for (const { page, url } of pages) {
      for (const lang of locales) {
        const pathname = url.replace("<lang>", lang);
        // #354: the tags Next itself attaches to this page's cache entry.
        const { tags } = await getImplicitTags(page, { pathname }, null);
        expect(purged.filter((tag) => tags.includes(tag)), `${pathname} (${page}) tags ${tags.join(" ")}`).not.toEqual([]);
      }
    }
    expect(result.success).toBe(true);
  });

  it("names no bare /rankings or /tools path", async () => {
    await invalidateRankingsCache();
    const paths = nextCache.revalidatePath.mock.calls.map(([path]) => path);

    expect(paths.filter((p) => p === "/rankings" || p === "/tools")).toEqual([]);
  });
});

describe("rankings page data (#354, #368)", () => {
  // #368: the page reads the board from the database, so no fetch-cache entry outlives the
  // page's own ISR entry; the route-pattern purge above (`/[lang]/rankings` layout) reaches it.
  it("makes no fetch whose cache entry could outlive the page purge", async () => {
    const fetchSpy = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () =>
      Response.json({ rankings: [], list_meta: null })
    );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      await RankingListPage({ lang: "en", list: "harness" });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rankingsPagePaths()).toContainEqual({ path: "/[lang]/rankings", type: "layout" });
  });
});
