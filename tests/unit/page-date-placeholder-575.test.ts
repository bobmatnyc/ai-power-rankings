import { describe, expect, it } from "vitest";
import {
  extractPagePublishedDate,
  namesFullDate,
  parsePageDate,
  stalePageDate,
} from "../../lib/services/page-published-date";
import { PublishedDateRejectedError, resolveEffectivePublishedDate } from "../../lib/services/published-date-resolver";

/**
 * Why: #575 — run a218cdbd refused `openai.com/pa-IN/index/codex-for-almost-everything` at
 * insert and logged `articleDate: 2025-01-01T00:00:00.000Z`; the page is dated 2026-04-16. The
 * JavaScript date parser reads a year-only or foreign-language date ("ਅਪ੍ਰੈਲ 2025") as
 * January 1, and that placeholder became the deciding, logged date.
 * What: A value that does not state a day, month and year is not a date: the page field is
 * skipped, the LLM date "2025" is skipped, and the insert-time refusal logs the real date.
 * A localised December date is not read as January 1 and marked stale by the probe.
 * Test: `npx vitest run tests/unit/page-date-placeholder-575.test.ts`.
 */

const NOW = Date.UTC(2026, 11, 21, 6, 0, 0);
const page = (dateText: string, extra = "") =>
  `<html><head><script>{"publicationDateText":"${dateText}"}</script></head><body>${extra}<p>Codex</p></body></html>`;

describe("partial dates are not dates (#575)", () => {
  it.each(["2025", "ਅਪ੍ਰੈਲ 2025", "१६ अप्रैल 2026", "April 16", "2025-01", "© 2025", "May 2026"])(
    "parsePageDate(%j) is null",
    (value) => {
      expect(namesFullDate(value)).toBe(false);
      expect(parsePageDate(value)).toBeNull();
    }
  );

  it.each([
    ["August 7, 2025", "2025-08-07T00:00:00.000Z"],
    ["16. April 2026", "2026-04-16T00:00:00.000Z"],
    ["Thu, 16 Apr 2026 10:00:00 GMT", "2026-04-16T10:00:00.000Z"],
    ["2026-04-16T10:00:00Z", "2026-04-16T10:00:00.000Z"],
    ["2025-11-13", "2025-11-13T00:00:00.000Z"],
  ])("still reads the full date %j", (value, iso) => {
    expect(parsePageDate(value)?.toISOString()).toBe(iso);
  });
});

describe("the insert-time stale refusal logs the real date (#575)", () => {
  it("skips a localised page field that parses as January 1 and refuses on the article's date", () => {
    const pageDate = extractPagePublishedDate(page("ਅਪ੍ਰੈਲ 2025"));
    expect(pageDate).toBeNull();

    let refused: unknown;
    try {
      resolveEffectivePublishedDate({ articleDate: "2026-04-16", pageDate, discoveredVia: "window", nowMs: NOW });
    } catch (error) {
      refused = error;
    }

    expect(refused).toBeInstanceOf(PublishedDateRejectedError);
    expect(refused).toMatchObject({ reason: "stale_article_date", articleDate: "2026-04-16T00:00:00.000Z" });
  });

  it("does not let a year-only LLM date decide; the page's <time> date does", () => {
    const pageDate = extractPagePublishedDate(page("ਅਪ੍ਰੈਲ 2025", '<time datetime="2026-04-16">16</time>'));

    expect(() =>
      resolveEffectivePublishedDate({ articleDate: "2025", pageDate, discoveredVia: "window", nowMs: NOW })
    ).toThrow(expect.objectContaining({ articleDate: "2026-04-16T00:00:00.000Z" }));
  });

  // Error arm: with no full date anywhere, the candidate is refused as unverified, never inserted.
  it("refuses a candidate whose only dates are placeholders", () => {
    const pageDate = extractPagePublishedDate(page("ਅਪ੍ਰੈਲ 2025"));

    expect(() =>
      resolveEffectivePublishedDate({ articleDate: "2025", pageDate, discoveredVia: "window", nowMs: NOW })
    ).toThrow(expect.objectContaining({ reason: "unverified_search_date", articleDate: null }));
  });

  it("does not mark a localised December page stale in the probe as if it were January 1", () => {
    expect(stalePageDate(extractPagePublishedDate(page("ਦਸੰਬਰ 2026")), NOW, 14)).toBeNull();
  });
});

describe("a year-only date is never stored on the manual path (#575 review)", () => {
  it.each([
    ["an LLM date", { articleDate: "2025" }],
    ["a search date", { searchDate: "2025" }],
    ["both", { articleDate: "2025", searchDate: "ਅਪ੍ਰੈਲ 2025" }],
  ])("ignores a year-only %s and falls back to the ingest time, not January 1", (_label, dates) => {
    const resolved = resolveEffectivePublishedDate({ ...dates, nowMs: NOW });

    // The year-only value parses to some instant in 2025 (January 1, shifted by the host's zone).
    expect(resolved.date.getUTCFullYear()).toBeGreaterThan(2025);
    expect(resolved.source).toBe("fallback");
  });

  it("uses a full search date when the LLM date is only a year", () => {
    const searchDate = "2026-12-20T09:00:00.000Z";
    expect(resolveEffectivePublishedDate({ articleDate: "2025", searchDate, nowMs: NOW })).toEqual({
      date: new Date(searchDate),
      source: "search",
    });
  });
});
