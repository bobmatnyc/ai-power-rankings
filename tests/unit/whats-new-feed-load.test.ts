import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadList } from "../../lib/load-list";
const feedGET = vi.hoisted(() => vi.fn());
vi.mock("../../app/api/whats-new/route", () => ({ GET: feedGET }));

/**
 * Regression tests for #152 — both `/api/semantic/v1/updates` consumers tell a failed
 * read from an empty feed.
 *
 * Why: the recent-updates page and the What's New modal turned a 503 (or a
 * network error) into an empty list, so users saw "no updates" instead of an
 * error.
 * The page calls the semantic operation in process. The modal uses HTTP.
 * Test: `npx vitest run tests/unit/whats-new-feed-load.test.ts`. No network.
 */

// `server-only` throws outside the react-server export condition that Next.js
// resolves for server components; the page reads its dictionary through it.
vi.mock("server-only", () => ({}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubFetch(response: Response | Error) {
  return vi.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
}

const EMPTY_STATE = "No Recent Updates";

async function renderRecentPage(response: Response | Error) {
  feedGET.mockImplementationOnce(stubFetch(response));
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const { default: RecentUpdatesPage } = await import(
    "../../app/[lang]/whats-new/recent/page"
  );
  const element = await RecentUpdatesPage({ params: Promise.resolve({ lang: "en" }) });
  return { html: renderToStaticMarkup(element), fetchMock };
}

describe("whats-new recent page (#152)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["a 503", json({ error: "News temporarily unavailable" }, 503)],
    ["a network error", new TypeError("fetch failed")],
  ])("renders the error state, not the empty state, on %s", async (_label, response) => {
    const { html } = await renderRecentPage(response);

    expect(html).toContain('role="alert"');
    expect(html).toContain("Try Again");
    expect(html).not.toContain(EMPTY_STATE);
  });

  it("renders the empty state for a successful empty feed, uncached", async () => {
    const { html, fetchMock } = await renderRecentPage(json({ feed: [] }));

    expect(html).toContain(EMPTY_STATE);
    expect(html).not.toContain('role="alert"');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(feedGET.mock.lastCall?.[0].nextUrl.searchParams.get("days")).toBe("7");
  });
});

describe("whats-new recent page feed origin (#219)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("loads the feed without an HTTP origin, when NEXT_PUBLIC_BASE_URL is unset", async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", undefined);
    const item = {
      type: "platform",
      date: new Date().toISOString(),
      id: "p-219",
      title: "Feed origin regression item",
      description: "Rendered from a stubbed 200 feed.",
      category: "platform",
      changeType: "fix",
      version: "1.0.0",
    };
    const { html, fetchMock } = await renderRecentPage(json({ feed: [item] }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(html).toContain(item.title);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain(EMPTY_STATE);
  });
});

describe("What's New modal feed read (#152)", () => {
  it("reports a 503 as a failure, not as an empty feed", async () => {
    const result = await loadList("/api/semantic/v1/updates?days=7", "feed", undefined, stubFetch(
      json({ error: "News temporarily unavailable" }, 503)
    ) as unknown as typeof fetch);

    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("items");
  });

  it("reports a successful empty feed as success with no items", async () => {
    const result = await loadList("/api/semantic/v1/updates?days=7", "feed", undefined, stubFetch(
      json({ feed: [] })
    ) as unknown as typeof fetch);

    expect(result).toEqual({ ok: true, items: [] });
  });

  it("renders the error card, with a retry, before the empty state on a 503", () => {
    const source = readFileSync(
      join(__dirname, "..", "..", "components/ui/whats-new-modal.tsx"),
      "utf8"
    );

    expect(source).toContain('loadList<UnifiedFeedItem>("/api/semantic/v1/updates?days=7", "feed")');

    const errorBranch = source.indexOf("{feedFailed ? (");
    const retry = source.indexOf("Try Again");
    const empty = source.indexOf("No recent updates to show");
    expect(errorBranch).toBeGreaterThan(-1);
    // #152: the modal mounts outside I18nProvider in the layout fallback.
    expect(source).not.toContain('from "@/i18n/client"');
    expect(retry).toBeGreaterThan(errorBranch);
    expect(empty).toBeGreaterThan(retry);
  });
});
