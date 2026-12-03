/**
 * #524: every purge that reaches the ranking pages also revalidates the `rankings` data-cache tag.
 *
 * Why: the board read is cached under `rankings` (`loadCurrentRankingsCached`). A purge that
 *   regenerates `/en` or `/en/rankings` but leaves that entry would re-render the old board.
 * What: with `next/cache` stubbed, calls each purge entry point that reaches the ranking
 *   pages or the rankings data and checks it revalidates `RANKINGS_CACHE_TAG`: the three
 *   service purges and `GET /api/revalidate` for each path form. A source scan lists every
 *   module outside the service that calls `revalidatePath` or `revalidateTag` itself, so a
 *   new direct purge site fails here until it is classified.
 *   Callers of the service purges (publish, set-current, regenerate, article ingest and
 *   edits, daily news) are covered by their own tests; they purge only through the service.
 * Test: `npx vitest run tests/unit/rankings-cache-tag-purge-524.test.ts`. No network.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const nextCache = vi.hoisted(() => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: <T,>(fn: T) => fn }));
vi.mock("next/cache", () => nextCache);

import { GET as revalidateGET } from "../../app/api/revalidate/route";
import { invalidateAllCaches, invalidateArticleCache, invalidateRankingsCache } from "../../lib/cache/invalidation.service";
import { RANKINGS_CACHE_TAG } from "../../lib/rankings/cached-current-rankings";

const ROOT = path.resolve(__dirname, "../..");

beforeEach(() => {
  nextCache.revalidatePath.mockClear();
  nextCache.revalidateTag.mockClear();
  process.env["CRON_SECRET"] = "fixture-secret";
});

const tags = () => nextCache.revalidateTag.mock.calls.map((c) => c[0]);

describe("#524 each ranking purge revalidates the rankings data-cache tag", () => {
  const services = { invalidateRankingsCache, invalidateArticleCache, invalidateAllCaches };
  for (const [name, purge] of Object.entries(services)) {
    it(`${name}()`, async () => {
      await purge();
      expect(tags()).toContain(RANKINGS_CACHE_TAG);
    });
  }

  for (const query of ["", "path=/", "path=all", "path=/en", "path=/en/rankings", "path=/news"]) {
    it(`GET /api/revalidate?${query}`, async () => {
      const res = await revalidateGET(new NextRequest(`http://localhost/api/revalidate?secret=fixture-secret&${query}`));
      expect(res.status).toBe(200);
      expect(tags()).toContain(RANKINGS_CACHE_TAG);
    });
  }

  it("GET /api/revalidate with a bad secret purges nothing", async () => {
    const res = await revalidateGET(new NextRequest("http://localhost/api/revalidate?secret=wrong&path=/"));
    expect(res.status).toBe(401);
    expect(tags()).toEqual([]);
  });
});

describe("#524 every direct purge site is classified", () => {
  // Modules (besides the service) that call revalidatePath/revalidateTag themselves, and why each is safe.
  const DIRECT_PURGE_SITES: Record<string, string> = {
    "app/api/revalidate/route.ts": "revalidates RANKINGS_CACHE_TAG on every call (tested above)",
    "app/api/admin/news/route.ts": "purges /api/whats-new and /api/news only",
    "lib/db/repositories/articles/articles-core.repository.ts": "purges /api/whats-new and /api/news only",
    "lib/services/weekly-digest.service.ts": "purges the whats-new and insights pages only",
  };

  it("lists exactly the modules that purge outside the invalidation service", () => {
    const out = execFileSync("git", ["grep", "-l", "-E", "revalidate(Path|Tag)\\(", "--", "app", "lib", ":!*.test.ts", ":!*.test.tsx"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const sites = out
      .split("\n")
      .filter(Boolean)
      .filter((f) => f !== "lib/cache/invalidation.service.ts" && !f.endsWith(".md"));
    expect(sites.sort()).toEqual(Object.keys(DIRECT_PURGE_SITES).sort());
  });

  it("the news, articles and digest sites purge no ranking page", () => {
    for (const file of Object.keys(DIRECT_PURGE_SITES).filter((f) => f !== "app/api/revalidate/route.ts")) {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      const purged = [...source.matchAll(/revalidatePath\(\s*(['"`][^'"`]*['"`]|\w+)/g)].map((m) => m[1]);
      for (const target of purged) expect(target, `${file}: ${target}`).not.toMatch(/^['"`](\/|\/\[lang\]|\/en|\/rankings|\/tools)['"`]$/);
    }
  });
});
