/**
 * Why: #588 review — the resolver now returns no published date for a manual ingest whose only
 * date is one the page does not state. `createArticle` replaced any falsy `publishedDate` with
 * `new Date()`, so that article would still be stored dated today and list as fresh news.
 * What: runs the REAL ArticlesCoreRepository.createArticle against a fake db and asserts the
 * inserted row keeps an explicit null published date; an omitted one still defaults to now.
 * Test: `npx vitest run tests/unit/articles-core-null-published-date-588.test.ts`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const inserted: Array<Record<string, unknown>> = [];
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    insert: () => ({
      values: (row: Record<string, unknown>) => {
        inserted.push(row);
        return { returning: async () => [{ id: "article-588", ...row }] };
      },
    }),
  }),
}));

import { ArticlesCoreRepository } from "../../lib/db/repositories/articles/articles-core.repository";

beforeEach(() => {
  inserted.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("ArticlesCoreRepository.createArticle published date (#588 review)", () => {
  it("keeps an explicit null published date instead of stamping today", async () => {
    await new ArticlesCoreRepository().createArticle({ slug: "a", title: "A", publishedDate: null } as never);
    expect(inserted[0]?.publishedDate).toBeNull();
  });

  it("still defaults an omitted published date to now", async () => {
    const before = Date.now();
    await new ArticlesCoreRepository().createArticle({ slug: "b", title: "B" } as never);
    expect((inserted[0]?.publishedDate as Date).getTime()).toBeGreaterThanOrEqual(before);
  });
});
