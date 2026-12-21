import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #516 — vendor feeds are untrusted text from ten sites. One bad feed must cost its own items
 * only, and a feed item must be recent, on topic and on the feed's own hosts.
 * What: The feed stage against a fake DNS and a fake `fetch`: source list, date window, caps, text
 * cleaning, link rule, scope, search merge, and one case per failure, each with a healthy feed beside
 * it. tests/fixtures/feeds-516 holds trimmed snapshots taken on 2026-12-20.
 * Test: `npx vitest run tests/unit/feed-discovery-516.test.ts`. No network, no database.
 */

vi.unmock("../../lib/services/feed-discovery");
const dns = vi.hoisted(() => ({ addresses: {} as Record<string, string> }));
vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => [{ address: dns.addresses[host] ?? "93.184.215.14", family: 4 }],
}));

import { isVendorHost } from "../../lib/services/candidate-prefilter";
import {
  DISCOVERY_FEEDS,
  FEED_LIMITS,
  fetchDiscoveryFeeds,
  selectFeedCandidates,
  type DiscoveryFeed,
  type FeedCandidate,
  type FeedFetch,
} from "../../lib/services/feed-discovery";
import { cleanFeedText, parseRss } from "../../lib/services/feed-parser";
import { PAGE_FETCH_MAX_BYTES } from "../../lib/services/public-page-fetch";
import { sameArticle } from "../../lib/services/url-identity";

const NOW = Date.parse("2026-12-19T06:00:00Z");
const DAY = 86_400_000;
const TOOLS = ["Claude Code", "GitHub Copilot", "Cursor", "Lovable", "Replit Agent"];
const FEED: DiscoveryFeed = { name: "bad", url: "https://bad.example/rss", hosts: ["bad.example"] };
const GOOD: DiscoveryFeed = { name: "good", url: "https://good.example/rss", hosts: ["good.example"] };

interface Item {
  title?: string;
  link?: string;
  date?: string | null;
  description?: string;
}
const at = (offsetDays: number): string => new Date(NOW + offsetDays * DAY).toUTCString();
const escape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const itemXml = ({ title = "Claude Code ships", link = "https://bad.example/a", date = at(-1), description = "" }: Item) =>
  `<item><title>${escape(title)}</title><link>${escape(link)}</link>${
    date === null ? "" : `<pubDate>${date}</pubDate>`
  }<description>${escape(description)}</description></item>`;
const rss = (...items: Item[]): string =>
  `<?xml version="1.0"?><rss version="2.0"><channel><image><title>Logo</title><link>https://x.example</link></image>${items
    .map(itemXml)
    .join("")}</channel></rss>`;

const GOOD_BODY = rss({ link: "https://good.example/claude-code" });

/** `routes[url]` answers that URL; the good feed always answers. Returns the URLs contacted. */
function stubFetch(routes: Record<string, () => Response | Promise<Response>>): string[] {
  const contacted: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    contacted.push(url);
    if (url === GOOD.url) return new Response(GOOD_BODY);
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return route();
  });
  return contacted;
}
const readBad = (body: string) => {
  stubFetch({ [FEED.url]: () => new Response(body) });
  return fetchDiscoveryFeeds({ nowMs: NOW, feeds: [FEED] });
};

beforeEach(() => {
  dns.addresses = {};
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("feed source (AC1)", () => {
  it("reads exactly the ten ruled feeds, and each snapshot parses to dated items on its own hosts", async () => {
    expect(DISCOVERY_FEEDS.map((f) => f.name)).toEqual([
      "github", "openai", "claude", "google", "replit", "lovable", "zed", "mistral", "jetbrains", "sourcegraph",
    ]);
    const routes = Object.fromEntries(
      DISCOVERY_FEEDS.map((f) => [
        f.url,
        () => new Response(readFileSync(join(__dirname, "../fixtures/feeds-516", `${f.name}.xml`), "utf8")),
      ])
    );
    const contacted = stubFetch(routes);
    const { reports } = await fetchDiscoveryFeeds({ nowMs: Date.parse("2026-12-20T12:00:00Z") });
    expect(contacted.sort()).toEqual(DISCOVERY_FEEDS.map((f) => f.url).sort());
    for (const [name, r] of Object.entries(reports)) {
      expect(r, name).toMatchObject({ status: "ok", undated: 0, futureDated: 0, badLink: 0 });
      expect(r.read, name).toBeGreaterThanOrEqual(2);
    }
  });

  it("emits an item in the search-result shape, tagged window, with an ISO date", async () => {
    const { items } = await readBad(rss({ title: "Claude Code 3", link: "https://bad.example/a", description: "<p>Text</p>" }));
    expect(items).toEqual([
      {
        feed: "bad",
        title: "Claude Code 3",
        url: "https://bad.example/a",
        description: "Text",
        content: "Text",
        source: "bad.example",
        publishedDate: new Date(NOW - DAY).toISOString(),
        score: 0,
        discoveredVia: "window",
      },
    ]);
  });

  it("keeps items at most 2 days old and counts older, future-dated and undated ones", async () => {
    const { items, reports } = await readBad(
      rss(
        { title: "edge", date: at(-2) },
        { title: "past the edge", date: new Date(NOW - 2 * DAY - 1000).toUTCString() },
        { title: "future", date: at(0.01) },
        { title: "undated", date: null },
        { title: "bad date", date: "soon" }
      )
    );
    expect(items.map((i) => i.title)).toEqual(["edge"]);
    expect(reports.bad).toMatchObject({ status: "ok", items: 5, read: 2, tooOld: 1, futureDated: 1, undated: 2 });
  });

  it("reads the 30 newest items, whatever order the feed lists them in", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ title: `n${i}`, date: at(-1.9 + i * 0.04) }));
    const { items, reports } = await readBad(rss(...many));
    expect(reports.bad).toMatchObject({ items: 40, read: 30 });
    expect(items.map((i) => i.title)).toEqual(Array.from({ length: 30 }, (_, i) => `n${39 - i}`));
  });

  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ftp://bad.example/a",
    "https://evil.example/a",
    "https://bad.example@evil.example/a",
    "https://bad.example.evil.example/a",
    "https://bad.example:8443/a",
    "/relative",
    "",
  ])("drops and counts an item link outside http(s) on the feed's hosts: %s", async (link) => {
    const { items, reports } = await readBad(rss({ link }));
    expect(items).toEqual([]);
    expect(reports.bad).toMatchObject({ read: 1, badLink: 1 });
  });

  const linkOf = (length: number, fill = "a"): string => {
    const base = "https://bad.example/claude-code-";
    return base + fill.repeat(length - base.length);
  };

  it("accepts a link of 2048 characters and drops and counts one of 2049", async () => {
    const { items, reports } = await readBad(rss({ link: linkOf(2048) }, { link: linkOf(2049) }));
    expect(items.map((i) => i.url)).toEqual([linkOf(2048)]);
    expect(reports.bad).toMatchObject({ read: 2, badLink: 1 });
  });

  it("drops a link that percent-encoding makes longer than 2048 characters", async () => {
    const link = linkOf(1000, "\u00e9");
    expect(new URL(link).href.length).toBeGreaterThan(2048);
    const { items, reports } = await readBad(rss({ link }, { link: linkOf(100, "\u00e9") }));
    expect(items.map((i) => i.url)).toEqual([new URL(linkOf(100, "\u00e9")).href]);
    expect(reports.bad).toMatchObject({ read: 2, badLink: 1 });
  });

  // The work is synchronous, so no time limit can stop it. Sizes double up to the fetch cap and the first
  // one over budget fails, so a run without the limit fails in seconds instead of hanging the suite. The
  // budget is relative to a title of the same size, which a slow machine slows down too.
  it("a 2 MB link with a long query costs little and loses only its own item", async () => {
    const search = Array.from({ length: 35 }, (_, i) => ({ url: `https://news.example/${i}` }));
    const run = async (hostileItem: string) => {
      const body = rss({ link: "https://bad.example/claude-code" }).replace("</channel>", `${hostileItem}</channel>`);
      stubFetch({ [FEED.url]: () => new Response(body) });
      const started = performance.now();
      const fetched = await fetchDiscoveryFeeds({ nowMs: NOW, feeds: [FEED, GOOD] });
      const { entered } = selectFeedCandidates(fetched, search, TOOLS, () => true);
      return { ms: performance.now() - started, urls: entered.map((i) => i.url).sort(), report: fetched.reports.bad };
    };
    const item = (title: string, link: string) =>
      `<item><title>${title}</title><link><![CDATA[${link}]]></link><pubDate>${at(-1)}</pubDate></item>`;
    let last: Awaited<ReturnType<typeof run>> | undefined;
    for (let bytes = PAGE_FETCH_MAX_BYTES / 64; bytes <= PAGE_FETCH_MAX_BYTES; bytes *= 2) {
      const size = bytes - 1_000; // room for the rest of the feed under the cap
      const control = await run(item("x".repeat(size), "https://bad.example/x"));
      last = await run(item("Claude Code", `https://bad.example/b?${"a&".repeat(size / 2)}`));
      expect(last.ms, `ms for a link of ${size} characters`).toBeLessThan(Math.max(1_000, 20 * control.ms));
    }
    expect(last?.urls).toEqual(["https://bad.example/claude-code", "https://good.example/claude-code"]);
    expect(last?.report).toMatchObject({ status: "ok", read: 2, badLink: 1, entered: 1 });
  }, 60_000);

  it("strips userinfo, tags and control characters, and bounds the title and snippet", async () => {
    const { items } = await readBad(
      rss({
        title: `<b>Claude</b> Code &amp;lt;script&amp;gt;x&#10; ${"t".repeat(900)}`,
        link: "https://user:pw@bad.example/a",
        description: `<img src=x onerror=alert(1)><p>Body</p>${"d".repeat(60_000)}`,
      })
    );
    expect(items[0].url).toBe("https://bad.example/a");
    expect(items[0].title).toMatch(/^Claude Code &lt;script&gt;x t+$/);
    expect(items[0].title).toHaveLength(FEED_LIMITS.titleChars);
    expect(items[0].content).toMatch(/^Body d+$/);
    expect(items[0].content).toHaveLength(FEED_LIMITS.snippetChars);
    expect(cleanFeedText("&lt;script&gt;a&lt;/script&gt; <<b>i>", 99)).not.toMatch(/[<>]/);
    expect(cleanFeedText("&#xD800;&#x110000;&#0;ok &unknown;", 99)).toBe("ok &unknown;");
  });
});

describe("a failing feed gives 0 items and a status, and leaves the others alone (AC2)", () => {
  const run = async (limits: { feedTimeoutMs?: number; stageTimeoutMs?: number } = {}) => {
    const fetched = await fetchDiscoveryFeeds({ nowMs: NOW, feeds: [FEED, GOOD], ...limits });
    expect(fetched.items.map((i) => i.feed)).toEqual(["good"]);
    expect(fetched.reports.good).toMatchObject({ status: "ok", read: 1 });
    expect(fetched.reports.bad).toMatchObject({ items: 0, read: 0 });
    return fetched.reports.bad.status;
  };
  /** Headers arrive, the body never does, and the stream ignores the abort signal. */
  const stalledBody = () => new Response(new ReadableStream({ pull: () => new Promise(() => undefined) }));

  it("a body that stalls is cut off at the feed limit", async () => {
    stubFetch({ [FEED.url]: stalledBody });
    expect(await run({ feedTimeoutMs: 50 })).toBe("timeout");
  }, 2_000);

  it("a feed limit above the stage limit does not extend the stage", async () => {
    stubFetch({ [FEED.url]: stalledBody });
    expect(await run({ feedTimeoutMs: 60_000, stageTimeoutMs: 50 })).toBe("timeout");
  }, 2_000);

  it("the default limits are at most 5 s per feed and 10 s for the stage", async () => {
    vi.useFakeTimers();
    stubFetch({ [FEED.url]: stalledBody });
    let status: string | undefined;
    const started = Date.now();
    void run().then((s) => (status = s));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(status).toBe("timeout");
    expect(Date.now() - started).toBeLessThanOrEqual(5_000);
    expect(FEED_LIMITS.stageTimeoutMs).toBeLessThanOrEqual(10_000);
  });

  it("HTTP 404, also when its body is a valid feed", async () => {
    stubFetch({ [FEED.url]: () => new Response(rss({}), { status: 404 }) });
    expect(await run()).toBe("http_404");
  });

  it.each([
    ["with a DOCTYPE", "<!DOCTYPE html><html><body><p>Blog</p></body></html>"],
    ["without one", "<html><body><p>Blog</p></body></html>"],
    ["holding a feed-shaped tree", `<html>${rss({}).replace(/^<\?xml[^>]*\?>/, "")}</html>`],
  ])("HTML served as 200, %s", async (_label, body) => {
    stubFetch({ [FEED.url]: () => new Response(body) });
    expect(await run()).toBe("not_a_feed");
  });

  it.each([
    ["cut off after a complete item", rss({}).replace("</channel></rss>", "")],
    ["a mismatched tag after a complete item", rss({}).replace("</channel>", "</chanel>")],
    ["an undefined entity", rss({}).replace("Claude", "&undefined; Claude")],
  ])("malformed XML: %s", async (_label, body) => {
    stubFetch({ [FEED.url]: () => new Response(body) });
    expect(await run()).toBe("malformed_xml");
  });

  it("an oversized body, although its feed is valid", async () => {
    const body = rss({ description: "d".repeat(PAGE_FETCH_MAX_BYTES) });
    stubFetch({ [FEED.url]: () => new Response(body) });
    expect(await run()).toBe("too_large");
  });

  // The parse is synchronous, so no time limit can stop it. Sizes double up to the fetch cap and the
  // first one over budget fails, so a quadratic parser fails in seconds instead of hanging the suite.
  // The budget is relative to a flat body of the same size, which a slow machine slows down too.
  it.each([
    ["never closed", (bytes: number) => `<rss>${"<a>".repeat((bytes - 5) / 3)}`, "malformed_xml"],
    ["closed, inside an item title", (bytes: number) => {
      const depth = Math.floor((bytes - 80) / 7);
      return `<rss><channel><item><title>${"<a>".repeat(depth)}${"</a>".repeat(depth)}</title></item></channel></rss>`;
    }, "ok"],
  ] as const)("tags nested to the 2 MB cap parse in linear time: %s", async (_label, nested, status) => {
    const elapsed = (body: string): number => {
      const started = performance.now();
      try {
        parseRss(body);
      } catch {
        // Only the time matters here; the status is checked below.
      }
      return performance.now() - started;
    };
    for (let bytes = PAGE_FETCH_MAX_BYTES / 32; bytes <= PAGE_FETCH_MAX_BYTES; bytes *= 2) {
      const flat = `<rss>${"<a></a>".repeat(bytes / 7)}</rss>`;
      const budgetMs = Math.max(1_000, 20 * elapsed(flat));
      expect(elapsed(nested(bytes)), `ms for ${bytes} bytes`).toBeLessThan(budgetMs);
    }
    stubFetch({ [FEED.url]: () => new Response(nested(PAGE_FETCH_MAX_BYTES)) });
    const { items, reports } = await fetchDiscoveryFeeds({ nowMs: NOW, feeds: [FEED, GOOD] });
    expect(items.map((i) => i.feed)).toEqual(["good"]);
    expect(reports.bad.status).toBe(status);
  }, 60_000);

  it("a redirect to a non-public address, which is never contacted", async () => {
    dns.addresses["inside.example"] = "169.254.169.254";
    const contacted = stubFetch({
      [FEED.url]: () => new Response(null, { status: 302, headers: { location: "http://inside.example/rss" } }),
      "http://inside.example/rss": () => new Response(rss({})),
    });
    expect(await run()).toBe("refused");
    expect(contacted).not.toContain("http://inside.example/rss");
  });

  it("a network error", async () => {
    stubFetch({ [FEED.url]: () => Promise.reject(new TypeError("fetch failed")) });
    expect(await run()).toBe("failed");
  });

  it("entity expansion: a document that declares entities is refused before any is read", async () => {
    const levels = Array.from({ length: 9 }, (_, i) => `<!ENTITY l${i + 1} "${`&l${i};`.repeat(10)}">`).join("");
    const bomb = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY l0 "lol">${levels}<!ENTITY f SYSTEM "file:///etc/passwd">]>${rss(
      {}
    )
      .replace(/^<\?xml[^>]*\?>/, "")
      .replace("Claude Code ships", "&l9;&f;")}`;
    stubFetch({ [FEED.url]: () => new Response(bomb) });
    const started = performance.now();
    expect(await run()).toBe("not_a_feed");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

const candidate = (title: string, url: string, hoursAgo = 1): FeedCandidate => ({
  feed: "good",
  title,
  url,
  description: "",
  content: "",
  source: new URL(url).hostname,
  publishedDate: new Date(NOW - hoursAgo * 3_600_000).toISOString(),
  score: 0,
  discoveredVia: "window",
});
const fetchedOf = async (items: FeedCandidate[]): Promise<FeedFetch> => {
  stubFetch({});
  const { reports } = await fetchDiscoveryFeeds({ nowMs: NOW, feeds: [GOOD] });
  return { items, reports };
};
const select = async (items: FeedCandidate[], search: Array<{ url: string }> = [], keeps = () => true) => {
  const fetched = await fetchedOf(items);
  return { ...selectFeedCandidates(fetched, search, TOOLS, keeps), report: fetched.reports.good };
};

describe("feed scope (AC1)", () => {
  it.each([
    ["Seedance 2.6 now available on AI Gateway", "https://vercel.com/changelog/seedance"],
    ["Market beyond your means", "https://openai.com/index/market-beyond-your-means"],
    ["Mistral 5. Nano and Flash", "https://mistral.ai/news/mistral-5/"],
    // The host names a tool or a coding term; the item does not.
    ["Our office move", "https://blog.github.com/news/our-office-move/"],
    ["Our office move", "https://replit.com/blog/our-office-move"],
    ["Our office move", "https://lovable.dev/blog/our-office-move"],
  ])("a vendor host alone does not keep an item: %s (%s)", async (title, url) => {
    const { entered, report } = await select([candidate(title, url)]);
    expect(entered).toEqual([]);
    expect(report.offTopic).toBe(1);
  });

  it.each([
    ["How GitHub Copilot Fusion picks a model", "https://blog.github.com/a/b/"],
    ["What we learned", "https://claude.com/resources/articles/claude-code-in-practice"],
    ["Cloud Agents can now review pull requests", "https://replit.com/blog/x"],
  ])("a tool or coding term in the title or the path keeps it: %s", async (title, url) => {
    expect((await select([candidate(title, url)])).entered).toHaveLength(1);
  });

  it("at most 10 enter, the newest, after scope", async () => {
    const onTopic = Array.from({ length: 13 }, (_, i) => candidate(`Claude Code ${i}`, `https://good.example/p${i}`, 40 - i));
    const offTopic = Array.from({ length: 5 }, (_, i) => candidate("Office", `https://good.example/o${i}`, 0.1));
    const { scoped, entered, report } = await select([...offTopic, ...onTopic]);
    expect(scoped).toHaveLength(13);
    expect(entered.map((i) => i.title)).toEqual(Array.from({ length: 10 }, (_, i) => `Claude Code ${12 - i}`));
    expect(report).toMatchObject({ offTopic: 5, overCap: 3, entered: 10 });
  });
});

describe("one candidate per article (AC1)", () => {
  const FEED_URL = "https://blog.github.com/ai-and-ml/copilot-cli-update/";
  const SEARCH_URL = "https://github.blog/ai-and-ml/copilot-cli-update/?utm_source=x";
  const item = () => candidate("Copilot CLI update", FEED_URL);

  it("keeps the search copy when its pass would keep it", async () => {
    const search = [{ url: SEARCH_URL }, { url: "https://other.example/a" }];
    const { merged, entered, report } = await select([item()], search);
    expect(merged).toEqual(search);
    expect(entered).toEqual([]);
    expect(report.duplicate).toBe(1);
  });

  it("keeps the feed copy when the search pass would drop its own", async () => {
    const { merged } = await select([item()], [{ url: SEARCH_URL }], () => false);
    expect(merged.map((r) => r.url)).toEqual([FEED_URL]);
  });

  it("collapses two feed items for one article", async () => {
    const { entered, report } = await select([item(), candidate("Copilot CLI update", `${FEED_URL}?utm_source=rss`)]);
    expect(entered).toHaveLength(1);
    expect(report.duplicate).toBe(1);
  });

  it("blog.github.com is github.blog for identity and for the vendor rule; other subdomains are not", () => {
    expect(sameArticle("https://blog.github.com/a/b/", "https://github.blog/a/b")).toBe(true);
    expect(sameArticle("https://docs.github.com/a/b/", "https://github.blog/a/b")).toBe(false);
    expect(isVendorHost("https://blog.github.com/a/b/")).toBe(true);
    expect(isVendorHost("https://docs.github.com/a/b/")).toBe(false);
  });
});
