import { describe, expect, it } from "vitest";
import { OFF_TOPIC_REASON, indexPageRule, isVendorHost, prefilterCandidates } from "../../lib/services/candidate-prefilter";

/**
 * Why: #516 A3 — the coding-scope rule ran only on recency-only results, so primary and
 * vendor results about general AI news were fetched and scored (11 of 18 assessed on
 * 2026-12-19 scored below 5 on relevance).
 * What: The rule now applies to every pass. A result is kept when its title or URL names a
 * tracked tool or an AI-coding term, or its host is a vendor domain (the vendor pass and
 * the vendor domain list exist to feed the scorer first-party pages). No pass reads the
 * snippet. A failure inside the rule keeps the candidate and is counted.
 * Test: `npx vitest run tests/unit/coding-scope-all-passes-516.test.ts`.
 */

const TOOLS = ["Claude Code", "Cursor", "GitHub Copilot"];
const GENERAL = "Micron closes the year on a reassuring note for chip demand";

const at = (url: string, title: string, discoveredVia?: "recency" | "window", extra: object = {}) => ({
  url,
  title,
  ...(discoveredVia ? { discoveredVia } : {}),
  ...extra,
});

describe("coding scope on every pass (#516)", () => {
  it.each(["recency", "window", undefined] as const)("drops general news from the %s pass", (pass) => {
    const { kept, dropped } = prefilterCandidates([at("https://news.example.com/micron", GENERAL, pass)], TOOLS);
    expect(kept).toEqual([]);
    expect(dropped.map((d) => [d.outcome, d.reason])).toEqual([["skipped_off_topic", OFF_TOPIC_REASON]]);
  });

  it("keeps a result whose title names a tracked tool or a coding term, on a window pass", () => {
    const { kept } = prefilterCandidates(
      [
        at("https://a.example/1", "Claude Code adds background tasks", "window"),
        at("https://a.example/2", "A new debugger for large codebases", "window"),
      ],
      TOOLS
    );
    expect(kept).toHaveLength(2);
  });

  it("keeps a result whose URL names the tool when the title does not", () => {
    const { kept } = prefilterCandidates([at("https://a.example/news/cursor-3-launch", "Big launch day", "window")], TOOLS);
    expect(kept).toHaveLength(1);
  });

  it("keeps a vendor-domain result with a general title, and a subdomain of a vendor domain", () => {
    const { kept } = prefilterCandidates(
      [
        at("https://openai.com/index/devday-2026-recap", "DevDay 2026 Recap", "window"),
        at("https://blog.jetbrains.com/blog/2026/12/15/x-y", GENERAL, "window"),
      ],
      TOOLS
    );
    expect(kept).toHaveLength(2);
  });

  it("does not treat a look-alike host as a vendor domain", () => {
    expect(isVendorHost("https://notopenai.com/x")).toBe(false);
    expect(isVendorHost("https://openai.com.evil.example/x")).toBe(false);
    expect(isVendorHost("https://www.openai.com/x")).toBe(true);
  });

  it("never matches the snippet, for any pass (inverted from the pre-#516 recency rule)", () => {
    const snippet = { description: "The release adds background agents and code review for developers." };
    const recency = prefilterCandidates([at("https://a.example/r", GENERAL, "recency", snippet)], TOOLS);
    const window = prefilterCandidates([at("https://a.example/w", GENERAL, "window", snippet)], TOOLS);
    expect(recency.kept).toHaveLength(0);
    expect(window.kept).toHaveLength(0);
  });

  it("reports, per evaluated candidate, vendor host and tracked-tool signals for the A2 counts", () => {
    const { evaluated } = prefilterCandidates(
      [
        at("https://openai.com/index/x", "Plain title", "window"),
        at("https://a.example/news/cc", "Claude Code ships", "window"),
        at("https://a.example/home/", "Home", "window"), // index page: not evaluated
      ],
      TOOLS
    );
    expect(evaluated.map((e) => [e.item.url, e.vendorDomain, e.namesTrackedTool])).toEqual([
      ["https://openai.com/index/x", true, false],
      ["https://a.example/news/cc", false, true],
    ]);
  });

  // Fail open: a rule that cannot run must neither drop nor silently pass; it keeps and counts.
  it("keeps every candidate and counts the errors when the rule cannot be built", () => {
    const items = [at("https://a.example/1", GENERAL, "window"), at("https://a.example/2", GENERAL, "recency")];
    const out = prefilterCandidates(items, null as unknown as string[]);
    expect(out.kept).toHaveLength(2);
    expect(out.dropped).toEqual([]);
    expect(out.scopeErrors).toBe(2);
  });

  it("keeps and counts only the candidate whose evaluation throws", () => {
    // The title reads fine for the index-page rule, then throws when the scope rule reads it.
    const reads = (() => {
      let n = 0;
      indexPageRule({ url: "https://a.example/news/1", get title() { n++; return GENERAL; } });
      return n;
    })();
    let seen = 0;
    const bad = {
      url: "https://a.example/news/1",
      discoveredVia: "recency" as const,
      get title(): string {
        if (++seen > reads) throw new Error("boom");
        return GENERAL;
      },
    };
    const out = prefilterCandidates([bad, at("https://a.example/news/2", GENERAL, "window")], TOOLS);
    expect(out.kept).toEqual([bad]);
    expect(out.dropped).toHaveLength(1);
    expect(out.scopeErrors).toBe(1);
  });
});
