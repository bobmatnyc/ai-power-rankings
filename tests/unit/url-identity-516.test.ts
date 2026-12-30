import { describe, expect, it } from "vitest";
import {
  dedupeByIdentity,
  sameArticle,
  stripUserinfo,
  UrlIdentityIndex,
  urlIdentityKey,
} from "../../lib/services/url-identity";

/**
 * Why: #516 A5 — the 2026-12-19 run met five openai.com pages again under other
 * spellings (`?src=`, `?cmid=`, `#main`, `/es-419/`, `/de-DE/`, userinfo), and the
 * 2026-12-20 run inserted one JetBrains post twice (locale and date path differ).
 * What: One identity for the in-run dedup, the duplicate-article check and the
 * rejected-URL memory. Positive cases are the real URLs from those runs; negative
 * cases are the merges that would hide a different article.
 * Test: `npx vitest run tests/unit/url-identity-516.test.ts`.
 */

const JB_EN = "https://blog.jetbrains.com/blog/2026/12/15/redefining-the-ide-intelligence-delivered-everywhere";
const JB_ZH = "https://blog.jetbrains.com/zh-hans/blog/2026/12/16/redefining-the-ide-intelligence-delivered-everywhere";

describe("stripUserinfo", () => {
  it("removes userinfo and leaves everything else of the URL alone", () => {
    expect(stripUserinfo("https://press@openai.com/index/chatgpt-for-your-most-ambitious-work")).toBe(
      "https://openai.com/index/chatgpt-for-your-most-ambitious-work"
    );
    expect(stripUserinfo("https://u:p@Example.com/A/B?x=1")).toBe("https://example.com/A/B?x=1");
  });

  it("returns a URL without userinfo, and a value that does not parse, unchanged", () => {
    const mixedCase = "https://Example.com/Path/Ä?Q=1#Frag";
    expect(stripUserinfo(mixedCase)).toBe(mixedCase);
    expect(stripUserinfo("not a url")).toBe("not a url");
  });
});

describe("one article, many spellings", () => {
  it.each([
    ["tracking param src", "https://openai.com/index/gpt-5-6?src=release", "https://openai.com/index/gpt-5-6"],
    [
      "tracking param cmid",
      "https://openai.com/index/gpt-5-1-for-developers?cmid=126f0554-bbbc-4f09-9f6d-25b0acc698f4",
      "https://openai.com/index/gpt-5-1-for-developers",
    ],
    ["fragment", "https://openai.com/index/introducing-gpt-5-for-developers#main", "https://openai.com/index/introducing-gpt-5-for-developers"],
    ["locale es-419", "https://openai.com/es-419/index/introducing-the-codex-app", "https://openai.com/index/introducing-the-codex-app"],
    ["locale de-DE", "https://openai.com/de-DE/index/codex-for-almost-everything", "https://openai.com/index/codex-for-almost-everything"],
    ["locale zh-hans", "https://blog.jetbrains.com/zh-hans/x/post-title", "https://blog.jetbrains.com/x/post-title"],
    ["bare locale de", "https://example.com/de/news/some-post", "https://example.com/news/some-post"],
    ["userinfo", "https://press@openai.com/x/post", "https://openai.com/x/post"],
    ["trailing slash", "https://techcrunch.com/2026/12/10/agent-ships/", "https://techcrunch.com/2026/12/10/agent-ships"],
    ["letter case and www", "HTTPS://WWW.Example.com/Path", "https://example.com/path"],
    ["utm_ prefix and param order", "https://a.example/p?b=1&utm_source=x&a=2", "https://a.example/p?a=2&b=1&utm_campaign=y"],
    ["language selector hl, the query form of a locale", "https://blog.google/products/new-gemini-agent?hl=en", "https://blog.google/products/new-gemini-agent"],
    ["gclid and fbclid", "https://a.example/p?gclid=1&fbclid=2", "https://a.example/p"],
    // #575: `ref` stays a referral parameter off GitHub, and a real region still reads as a locale.
    ["referral ref off GitHub", "https://a.example/p?ref=newsletter", "https://a.example/p"],
    ["locale ar-SA", "https://a.example/ar-SA/news/some-post", "https://a.example/news/some-post"],
  ])("same article: %s", (_label, a, b) => {
    expect(sameArticle(a, b)).toBe(true);
  });

  it("merges the real JetBrains pair: locale and date path both differ", () => {
    expect(sameArticle(JB_EN, JB_ZH)).toBe(true);
  });
});

describe("different articles stay different", () => {
  it.each([
    ["query that identifies content, id", "https://a.example/read?id=1", "https://a.example/read?id=2"],
    ["query that identifies content, p", "https://a.example/?p=10", "https://a.example/?p=11"],
    ["a content param is not dropped", "https://a.example/read?id=1", "https://a.example/read"],
    ["two-letter category that is not a language (ai)", "https://techcrunch.com/ai/some-story", "https://techcrunch.com/some-story"],
    ["bare uk is kept (also a section)", "https://a.example/uk/politics-story", "https://a.example/politics-story"],
    ["bare it is kept", "https://a.example/it/guide-to-things", "https://a.example/guide-to-things"],
    ["no-code is not a locale", "https://a.example/no-code/guide", "https://a.example/guide"],
    ["a lone locale is a homepage, not stripped", "https://a.example/de", "https://a.example/"],
    ["different path", "https://openai.com/index/gpt-5-6", "https://openai.com/index/gpt-5-7"],
    ["different host, same path", "https://a.example/blog/x-y", "https://b.example/blog/x-y"],
    // #575: GitHub's `ref` names a branch; `/ar-vr/` is a section ("AR/VR"), not Arabic in region VR.
    ["GitHub ?ref=main and ?ref=dev", "https://github.com/o/r/blob/x/README.md?ref=main", "https://github.com/o/r/blob/x/README.md?ref=dev"],
    ["GitHub ?ref= is kept", "https://github.com/o/r/tree/x?ref=main", "https://github.com/o/r/tree/x"],
    ["ar-vr is a section, not a locale", "https://a.example/ar-vr/headset-news-story", "https://a.example/headset-news-story"],
  ])("different: %s", (_label, a, b) => {
    expect(sameArticle(a, b)).toBe(false);
  });

  it("does not merge a recurring short slug on one host across dates (release-notes)", () => {
    expect(
      sameArticle("https://a.example/blog/2026/12/15/release-notes", "https://a.example/blog/2026/12/16/release-notes")
    ).toBe(false);
  });

  it("does not merge a long recurring slug a week apart (weekly column)", () => {
    const slug = "this-week-in-ai-coding-tools-and-agents";
    expect(sameArticle(`https://a.example/2026/12/01/${slug}`, `https://a.example/2026/12/08/${slug}`)).toBe(false);
  });

  it("merges a long slug in another locale up to 2 days apart and not 3", () => {
    const slug = "redefining-the-ide-intelligence-delivered-everywhere";
    const at = (day: string, locale = "") => `https://a.example${locale}/2026/12/${day}/${slug}`;
    expect(sameArticle(at("10"), at("12", "/de"))).toBe(true);
    expect(sameArticle(at("10"), at("13", "/de"))).toBe(false);
  });

  // A date shift alone is a daily column, not a copy: the locale prefix must differ too.
  it.each([
    ["no locale, 1 day apart", "", "16"],
    ["no locale, 2 days apart", "", "17"],
    ["the same locale prefix, 1 day apart", "/de-DE", "16"],
  ])("keeps a daily column apart: %s", (_label, locale, day) => {
    const at = (d: string) => `https://a.example${locale}/2026/12/${d}/daily-ai-coding-news-roundup-today`;
    expect(sameArticle(at("15"), at(day))).toBe(false);
    const items = [{ url: at("15") }, { url: at(day) }];
    expect(dedupeByIdentity(items)).toEqual({ kept: items, dropped: [] });
  });

  it("does not merge the same dated slug on another host or under another path prefix", () => {
    expect(sameArticle(JB_EN, JB_EN.replace("blog.jetbrains.com", "news.jetbrains.com"))).toBe(false);
    expect(sameArticle(JB_EN, JB_EN.replace("/blog/2026", "/press/2026"))).toBe(false);
  });
});

describe("UrlIdentityIndex", () => {
  it("matches an old raw entry by identity, and reports a hit the raw comparison missed", () => {
    const memory = new UrlIdentityIndex(["https://openai.com/index/gpt-5-6?src=release", "https://a.example/exact"]);
    expect(memory.has("https://openai.com/de-DE/index/gpt-5-6")).toBe(true);
    expect(memory.hasOnlyByIdentity("https://openai.com/de-DE/index/gpt-5-6")).toBe(true);
    expect(memory.has("https://a.example/exact")).toBe(true);
    expect(memory.hasOnlyByIdentity("https://a.example/exact")).toBe(false);
    expect(memory.has("https://a.example/other")).toBe(false);
  });

  it("gives a value that is not a URL one stable key and matches it only to itself", () => {
    expect(urlIdentityKey("Not A URL ")).toBe("raw:not a url");
    expect(new UrlIdentityIndex(["not a url"]).has("NOT A URL")).toBe(true);
  });
});

describe("dedupeByIdentity", () => {
  it("keeps the page without a locale prefix, whichever comes first, and keeps input order", () => {
    const other = { url: "https://a.example/other-post-about-agents" };
    const { kept, dropped } = dedupeByIdentity([{ url: JB_ZH }, other, { url: JB_EN }]);
    expect(kept.map((i) => i.url)).toEqual([other.url, JB_EN]);
    expect(dropped.map((i) => i.url)).toEqual([JB_ZH]);
  });
});
