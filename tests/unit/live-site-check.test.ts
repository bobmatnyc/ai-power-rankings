/**
 * Daily live-site check verdicts.
 *
 * Why: the check gates a scheduled workflow; a verdict that never fails is no alarm.
 * What: feeds fixture responses and a fixed clock to scripts/lib/live-site-checks.mjs.
 * Test: runs under `npm run test:unit`; no network.
 */
import { describe, expect, it } from "vitest";
import {
  checkDigestPage,
  checkDigestRss,
  checkHomeTitle,
  checkMonthlyInsights,
  checkNewsApi,
  checkRankingsApi,
  checkRankingsPage,
  checkRootRedirect,
  checkStatus200,
  checkTtfb,
  digestWeekKey,
  formatResult,
  DEGRADED_OUTPUT_PATTERNS as SCRIPT_DEGRADED_PATTERNS,
  isDegradedNewsItem,
  isRetryableStatus,
  isoWeekKey,
  monthlyInsightsKey,
  runCheck,
  previousMonthKey,
  summarize,
} from "../../scripts/lib/live-site-checks.mjs";
import { isoWeekKey as appIsoWeekKey, previousIsoWeek } from "../../lib/weekly-digest-window";
import { DEGRADED_OUTPUT_PATTERNS as APP_DEGRADED_PATTERNS } from "../../lib/article-summary";

const NOW = new Date("2026-11-18T12:00:00Z");
const res = (status: number, body = "", headers: Record<string, string> = {}) => ({ status, body, headers, ttfbMs: 100 });
const rankingsBody = (n: number, period = "2026-11", success = true) =>
  JSON.stringify({ success, data: { period, rankings: Array.from({ length: n }, (_, i) => ({ tool_id: String(i) })) } });
const toolLinks = (n: number) => Array.from({ length: n }, (_, i) => `<a href="/en/tools/tool-${i}">x</a>`).join("");

describe("page checks", () => {
  it("root redirect needs 307/308 to /en", () => {
    expect(checkRootRedirect(res(307, "", { location: "/en" })).level).toBe("PASS");
    expect(checkRootRedirect(res(308, "", { location: "https://aipowerranking.com/en" })).level).toBe("PASS");
    expect(checkRootRedirect(res(200)).level).toBe("FAIL");
    expect(checkRootRedirect(res(307, "", { location: "/de" })).level).toBe("FAIL");
    expect(checkRootRedirect({ error: "timeout" } as never).level).toBe("FAIL");
  });

  it("home needs 200 and a non-empty title", () => {
    expect(checkHomeTitle(res(200, "<title>AI Power Rankings</title>")).level).toBe("PASS");
    expect(checkHomeTitle(res(200, "<title>  </title>")).level).toBe("FAIL");
    expect(checkHomeTitle(res(500, "<title>x</title>")).level).toBe("FAIL");
  });

  it("rankings page needs >= 20 distinct tool links", () => {
    expect(checkRankingsPage(res(200, toolLinks(20))).level).toBe("PASS");
    expect(checkRankingsPage(res(200, toolLinks(19) + toolLinks(19))).level).toBe("FAIL");
  });

  it("status checks and digest pages need 200", () => {
    expect(checkStatus200("robots", res(200)).level).toBe("PASS");
    expect(checkStatus200("robots", res(404)).level).toBe("FAIL");
    expect(checkDigestPage(res(200), "2026-W46").level).toBe("PASS");
    expect(checkDigestPage(res(404), "2026-W46").level).toBe("FAIL");
  });

  it("rss must contain the week key", () => {
    expect(checkDigestRss(res(200, "<link>/weekly/2026-W46</link>"), "2026-W46").level).toBe("PASS");
    expect(checkDigestRss(res(200, "<link>/weekly/2026-W45</link>"), "2026-W46").level).toBe("FAIL");
  });

  it("monthly insights needs public cache-control (#470)", () => {
    expect(checkMonthlyInsights(res(200, "", { "cache-control": "public, max-age=0" }), "2026-10").level).toBe("PASS");
    expect(checkMonthlyInsights(res(200, "", { "cache-control": "private, no-store" }), "2026-10").level).toBe("FAIL");
    expect(checkMonthlyInsights(res(404), "2026-10").level).toBe("FAIL");
  });
});

describe("api checks", () => {
  it("rankings api needs success, >= 50 entries, current or previous month", () => {
    expect(checkRankingsApi(res(200, rankingsBody(50)), NOW).level).toBe("PASS");
    expect(checkRankingsApi(res(200, rankingsBody(60, "2026-10")), NOW).level).toBe("PASS");
    expect(checkRankingsApi(res(200, rankingsBody(49)), NOW).level).toBe("FAIL");
    expect(checkRankingsApi(res(200, rankingsBody(60, "2026-09")), NOW).level).toBe("FAIL");
    expect(checkRankingsApi(res(200, rankingsBody(60, "2026-11", false)), NOW).level).toBe("FAIL");
    expect(checkRankingsApi(res(200, "<html>"), NOW).level).toBe("FAIL");
  });

  it("news api needs newest event_date within 7 days", () => {
    const body = (...dates: string[]) => JSON.stringify({ news: dates.map((event_date) => ({ event_date })) });
    expect(checkNewsApi(res(200, body("2026-11-01T00:00:00Z", "2026-11-12T00:00:00Z")), NOW).level).toBe("PASS");
    expect(checkNewsApi(res(200, body("2026-11-10T00:00:00Z")), NOW).level).toBe("FAIL");
    expect(checkNewsApi(res(200, body()), NOW).level).toBe("FAIL");
  });
});

// See #521: on 2026-12-08 the check passed on two placeholder articles.
describe("news freshness ignores degraded articles", () => {
  const AT_1208 = new Date("2026-12-08T11:50:00Z");
  type Item = { event_date: string; title?: string; description?: string };
  const newsBody = (items: Item[]) => JSON.stringify({ news: items });
  const real = (event_date: string): Item => ({
    event_date,
    title: "Cursor ships background agents",
    description: "Cursor released background agents that run tasks in cloud sandboxes.",
  });
  const placeholders: Item[] = [
    {
      event_date: "2026-12-03T08:00:00Z",
      title: "SpaceX, Cursor and Grok Build (article body not captured, title inferred from URL)",
      description: "The article body was not captured; this title is inferred from the URL.",
    },
    {
      event_date: "2026-12-02T08:00:00Z",
      title: "Unavailable: article body not captured",
      description: "The URL suggests a New Stack piece on an AWS Ergo model; the article body is unavailable.",
    },
  ];

  it("the 2026-12-08 shape fails: the newest two are degraded and the next is over 7 days old", () => {
    const result = checkNewsApi(res(200, newsBody([...placeholders, real("2026-11-30T00:00:00Z")])), AT_1208);
    expect(result.level).toBe("FAIL");
    expect(result.detail).toBe(
      "newest non-degraded 2026-11-30T00:00:00.000Z is 8.5 days old (max 7); 2 of 3 items degraded"
    );
  });

  it("only degraded items within reach fails and says none is real", () => {
    const result = checkNewsApi(res(200, newsBody(placeholders)), AT_1208);
    expect(result.level).toBe("FAIL");
    expect(result.detail).toBe("no non-degraded news item with an event_date; 2 of 2 items degraded");
  });

  it("a fresh non-degraded article passes", () => {
    const result = checkNewsApi(res(200, newsBody([real("2026-12-07T09:00:00Z")])), AT_1208);
    expect(result.level).toBe("PASS");
    expect(result.detail).toBe("newest non-degraded 2026-12-07T09:00:00.000Z; 0 of 1 items degraded");
  });

  it("degraded articles mixed with a fresh real one pass and report the degraded count", () => {
    const result = checkNewsApi(res(200, newsBody([...placeholders, real("2026-12-04T00:00:00Z")])), AT_1208);
    expect(result.level).toBe("PASS");
    expect(result.detail).toBe("newest non-degraded 2026-12-04T00:00:00.000Z; 2 of 3 items degraded");
  });

  it("an empty list keeps its existing FAIL", () => {
    expect(checkNewsApi(res(200, newsBody([])), AT_1208)).toEqual({
      level: "FAIL",
      name: "api-news",
      detail: "no news item with an event_date",
    });
  });

  it("flags each #521 phrase and leaves ordinary news alone", () => {
    for (const text of [
      "The article body was not captured.",
      "Article body unavailable",
      "Full text could not be retrieved from the source.",
      "Title inferred from the URL.",
      "The page content is a cookie consent banner.",
    ]) {
      expect(isDegradedNewsItem({ title: "x", description: text })).toBe(true);
      expect(isDegradedNewsItem({ title: text, description: "x" })).toBe(true);
    }
    expect(isDegradedNewsItem({ title: "Standards body was not available for comment", description: "x" })).toBe(false);
    expect(isDegradedNewsItem({ title: "Browsers drop third-party cookie banners", description: "x" })).toBe(false);
    expect(isDegradedNewsItem({ event_date: "2026-12-07T00:00:00Z" })).toBe(false);
  });

  it("the phrase list mirrors findDegradedOutput's patterns in lib/article-summary.ts", () => {
    const shape = (list: ReadonlyArray<readonly [string, RegExp]>) =>
      list.map(([code, re]) => [code, re.source, re.flags]);
    expect(SCRIPT_DEGRADED_PATTERNS.length).toBeGreaterThan(0);
    expect(shape(SCRIPT_DEGRADED_PATTERNS)).toEqual(shape(APP_DEGRADED_PATTERNS));
  });
});

describe("week and month selection", () => {
  it("digest week flips at Monday 09:00Z", () => {
    // Monday 2026-11-16 is the first day of 2026-W47.
    expect(digestWeekKey(new Date("2026-11-16T08:59:59Z"))).toBe("2026-W45");
    expect(digestWeekKey(new Date("2026-11-16T09:00:00Z"))).toBe("2026-W46");
    expect(digestWeekKey(new Date("2026-11-22T23:59:59Z"))).toBe("2026-W46");
    expect(digestWeekKey(new Date("2026-11-15T23:00:00Z"))).toBe("2026-W45");
  });

  it("matches the app's previousIsoWeek after the cutoff, including the year turn", () => {
    for (const iso of ["2026-11-18T12:00:00Z", "2027-01-04T10:00:00Z", "2027-01-01T12:00:00Z"]) {
      const now = new Date(iso);
      if (now.getUTCDay() === 1 && now.getUTCHours() < 9) continue;
      expect(digestWeekKey(now)).toBe(previousIsoWeek(now).week);
      expect(isoWeekKey(now)).toBe(appIsoWeekKey(now));
    }
  });

  it("previous month wraps the year", () => {
    expect(previousMonthKey(NOW)).toBe("2026-10");
    expect(previousMonthKey(new Date("2027-01-05T00:00:00Z"))).toBe("2026-12");
  });
});

describe("ttfb and aggregation", () => {
  it("warns at 3 s and fails at 10 s", () => {
    expect(checkTtfb([{ path: "/", ttfbMs: 2999 }]).level).toBe("PASS");
    expect(checkTtfb([{ path: "/", ttfbMs: 100 }, { path: "/en", ttfbMs: 3000 }]).level).toBe("WARN");
    expect(checkTtfb([{ path: "/", ttfbMs: 10000 }]).level).toBe("FAIL");
  });

  it("exit code is 1 only when a FAIL is present", () => {
    const p = { level: "PASS", name: "a", detail: "ok" };
    const w = { level: "WARN", name: "b", detail: "slow" };
    const f = { level: "FAIL", name: "c", detail: "bad" };
    expect(summarize([p, w]).exitCode).toBe(0);
    expect(summarize([p, w, f])).toEqual({ line: "SUMMARY 1 pass, 1 warn, 1 fail", exitCode: 1 });
    expect(formatResult(f)).toBe("FAIL c bad");
  });
});

describe("month boundary, JSON shape, isolation", () => {
  it("insights month waits for the 08:00Z monthly-summary cron on the 1st", () => {
    expect(monthlyInsightsKey(new Date("2026-11-01T07:15:00Z"))).toBe("2026-09");
    expect(monthlyInsightsKey(new Date("2026-11-01T09:00:00Z"))).toBe("2026-10");
    expect(monthlyInsightsKey(new Date("2027-01-01T07:15:00Z"))).toBe("2026-11");
    expect(monthlyInsightsKey(NOW)).toBe("2026-10");
  });

  it("a null or non-object JSON body FAILs", () => {
    for (const body of ["null", "42", '"x"']) {
      expect(checkRankingsApi(res(200, body), NOW).level).toBe("FAIL");
      expect(checkNewsApi(res(200, body), NOW).level).toBe("FAIL");
    }
    const withNull = JSON.stringify({ news: [null, { event_date: "2026-11-17T00:00:00Z" }] });
    expect(checkNewsApi(res(200, withNull), NOW).level).toBe("PASS");
  });

  it("a throwing check becomes its own FAIL and later checks still run", async () => {
    const results = [
      await runCheck("boom", () => {
        throw new Error("bad shape");
      }),
      await runCheck("ok", async () => checkStatus200("ok", res(200))),
    ];
    expect(results.map(formatResult)).toEqual(["FAIL boom check threw: bad shape", "PASS ok 200"]);
    expect(summarize(results).exitCode).toBe(1);
  });

  it("retries only gateway statuses", () => {
    expect([502, 503, 504].every(isRetryableStatus)).toBe(true);
    expect([200, 404, 500].some(isRetryableStatus)).toBe(false);
  });
});
