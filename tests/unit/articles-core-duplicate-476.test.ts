/**
 * The createArticle throw site carries the typed duplicate error (#476).
 *
 * Why: the daily pipeline skips a duplicate only when the insert path throws
 * DuplicateSourceUrlError. Every pipeline test fakes ingestArticle, so a revert of
 * the throw site to a plain Error would pass them all and bring the 500 back.
 * What: runs the REAL ArticlesCoreRepository.createArticle against a fake db whose
 * duplicate read finds a row, and asserts the rejection's class and code.
 * Test: `npx vitest run tests/unit/articles-core-duplicate-476.test.ts`.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/db/connection", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ id: "existing-article-1", title: "Coding agent ships background tasks" }],
        }),
      }),
    }),
  }),
}));

import { ArticlesCoreRepository } from "../../lib/db/repositories/articles/articles-core.repository";
import {
  DUPLICATE_SOURCE_URL_CODE,
  DuplicateSourceUrlError,
} from "../../lib/db/repositories/articles/source-url";

describe("ArticlesCoreRepository.createArticle duplicate source URL (#476)", () => {
  it("rejects with DuplicateSourceUrlError carrying DUPLICATE_SOURCE_URL", async () => {
    const repo = new ArticlesCoreRepository();
    const sourceUrl = "https://techcrunch.com/2026/11/23/agent-ships-release/";

    const error = await repo
      .createArticle({ slug: "agent-ships-release", title: "Agent ships release", sourceUrl } as never)
      .then(
        () => undefined,
        (rejection: unknown) => rejection
      );

    expect(error).toBeInstanceOf(DuplicateSourceUrlError);
    expect((error as DuplicateSourceUrlError).code).toBe(DUPLICATE_SOURCE_URL_CODE);
    expect((error as DuplicateSourceUrlError).code).toBe("DUPLICATE_SOURCE_URL");
    expect((error as DuplicateSourceUrlError).existingArticleId).toBe("existing-article-1");
  });
});
