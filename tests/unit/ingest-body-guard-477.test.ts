import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #477 — ArticleDatabaseService.ingestArticle's URL case extracted,
 * analyzed and inserted with no body check. The admin ingest route that also
 * reached it was removed (ar-Tfi); article-ingestion.service still calls it.
 * What: Drives the db-service URL path with a cookie-banner page (Jina off,
 * `fetch` stubbed, analyzer and repository replaced) and asserts a typed
 * refusal before analysis.
 * Test: `npx vitest run tests/unit/ingest-body-guard-477.test.ts`. No network, no DB.
 */

const analyzeContent = vi.hoisted(() => vi.fn());
const repoCreate = vi.hoisted(() => vi.fn());

vi.mock("../../lib/services/jina-reader.service", () => ({
  jinaReaderService: { isAvailable: () => false, fetchArticle: vi.fn() },
}));
vi.mock("../../lib/db/connection", () => ({ getDb: () => ({}) }));
vi.mock("../../lib/db/repositories/articles.repository", () => ({
  ArticlesRepository: class {
    create = repoCreate;
    createArticle = repoCreate;
  },
}));

const COOKIE_BANNER_HTML = `<html><body><main>
<p>We use cookies and similar tracking technologies to improve your experience.</p>
<p>By clicking "Accept all", you consent to our use of cookies. You can manage preferences at any time.</p>
<p>See our Privacy Policy for details.</p></main></body></html>`;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(COOKIE_BANNER_HTML, { status: 200, headers: { "content-type": "text/html" } })
    )
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("URL ingest refuses a page with no article body (#477)", () => {
  it.each([true, false])(
    "rejects a cookie-banner page via ArticleDatabaseService (dryRun=%s)",
    async (dryRun) => {
      const { ArticleDatabaseService } = await import("../../lib/services/article-db-service");
      const service = new ArticleDatabaseService();
      Object.defineProperty(service, "aiAnalyzer", { value: { analyzeContent } });

      await expect(
        service.ingestArticle({ type: "url", input: "https://example.com/vercel", dryRun })
      ).rejects.toMatchObject({ name: "ArticleBodyRejectedError", reason: "boilerplate_body" });
      expect(analyzeContent).not.toHaveBeenCalled();
      expect(repoCreate).not.toHaveBeenCalled();
    }
  );
});
