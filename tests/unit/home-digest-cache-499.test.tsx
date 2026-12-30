/**
 * #499: the home card's digest read is cached under a tag that every digest write revalidates.
 *
 * Why: #499: `HomeInsightSlot` read `listDigests(1)` from Neon on every home render. The
 *   read is now cached, so the card must never be staler than before: each path that
 *   stores a digest has to drop the entry.
 * What: `next/cache` is replaced by a store that behaves like `unstable_cache` (JSON-stored,
 *   keyed by key parts and arguments, tagged, never keeps a rejection) whose `revalidateTag`
 *   drops every entry carrying the tag. The repository is in memory and OpenRouter is a
 *   stubbed `fetch`. The only digest writer is `generateWeeklyDigest`, reached only through
 *   `GET /api/cron/weekly-digest` (Vercel cron, and the weekly-digest-dispatch workflow's
 *   curl); each of its storing calls, plain and `?force=1`, is run through the route.
 *   A purge that throws leaves the row stored and is reported as `revalidation_failed`.
 * Test: `npx vitest run tests/unit/home-digest-cache-499.test.tsx`. No database, no network.
 */

import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NewWeeklyDigest, WeeklyDigest } from "../../lib/db/schema";
import type { DigestArticle } from "../../lib/services/weekly-digest-input";
import { countDigestWords } from "../../lib/weekly-digest-validate";

const store = vi.hoisted(() => {
  const entries = new Map<string, { body: string; tags: string[] }>();
  const tagCalls: string[] = [];
  const fail = { tag: false };
  return {
    entries,
    tagCalls,
    fail,
    revalidateTag: (tag: string) => {
      tagCalls.push(tag);
      // #499: models Next refusing the purge (e.g. no static generation store).
      if (fail.tag) throw new Error("no static generation store");
      for (const [key, entry] of entries) if (entry.tags.includes(tag)) entries.delete(key);
    },
    unstable_cache:
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>, keyParts: string[], options: { tags?: string[] } = {}) =>
      async (...args: A): Promise<R> => {
        const key = `${keyParts.join(",")}-${JSON.stringify(args)}`;
        const hit = entries.get(key);
        if (hit) return JSON.parse(hit.body) as R;
        const result = await fn(...args);
        entries.set(key, { body: JSON.stringify(result), tags: options.tags ?? [] });
        return result;
      },
  };
});
vi.mock("next/cache", () => ({ unstable_cache: store.unstable_cache, revalidateTag: store.revalidateTag, revalidatePath: () => {} }));

// The in-memory digest table, shared by the page reader and the writer's repository.
const db = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));
const repo = vi.hoisted(() => ({
  listDigests: vi.fn(async (limit: number) =>
    [...db.rows.values()].sort((a, b) => ((a as { week: string }).week < (b as { week: string }).week ? 1 : -1)).slice(0, limit)
  ),
}));
vi.mock("../../lib/services/weekly-digest.repository", () => ({
  listDigests: repo.listDigests,
  getStoredDigest: vi.fn(),
  listDigestWeeks: vi.fn(),
  createWeeklyDigestRepository: () => ({
    getByWeek: async (week: string) => db.rows.get(week) ?? null,
    loadArticles: async () => [article(1), article(2), article(3)],
    loadNewTools: async () => [],
    save: async (row: NewWeeklyDigest, overwrite: boolean) => {
      if (db.rows.has(row.week) && !overwrite) return false;
      db.rows.set(row.week, { ...row, createdAt: new Date(), updatedAt: new Date() });
      return true;
    },
  }),
}));
vi.mock("../../lib/startup-validation", () => ({ getOpenRouterApiKey: () => "test-key" }));
// validBody includes “New and changed”. Give the fixture a change in W43
// instead of depending on the current public release notes.
vi.mock("../../lib/data/changelog-entries", () => ({
  CHANGELOG_ENTRIES: [{
    id: "change-43", date: "2026-10-21T10:00:00Z", dateSource: "commit",
    version: "Unreleased", section: "Added", scope: null, changeType: "feature",
    title: "Rankings", description: "Compare scores.",
  }],
}));

vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: unknown }) => ({ href, children }) }));

import { HomeInsightSlot } from "../../components/insights/home-insight-card";
import { GET as cronGET } from "../../app/api/cron/weekly-digest/route";
import { loggers } from "../../lib/logger";
import { WEEKLY_DIGEST_CACHE_TAG, loadLatestDigestCached } from "../../lib/services/latest-weekly-digest-cache";

// A Monday 07:30 UTC run: the route generates the week before, 2026-W43.
const NOW = new Date("2026-10-26T07:30:00Z");
const NEW_WEEK = "2026-W43";
const OLD_WEEK = "2026-W42";

function article(n: number): DigestArticle {
  return {
    id: `a${n}`,
    slug: `story-${n}`,
    title: `Story ${n}`,
    summary: `${Array.from({ length: 99 }, () => "plain").join(" ")} end.`,
    publishedAt: new Date("2026-10-21T10:00:00Z"),
    toolMentions: [{ tool: "Alpha" }],
  };
}

const words = (n: number) => `${Array.from({ length: n - 1 }, () => "word").join(" ")} done.`;
function validBody(): string {
  const body = [
    words(40), "", "## The week in short",
    `- ${words(10)} [one](/en/news/story-1)`, `- ${words(10)} [two](/en/news/story-2)`, `- ${words(10)} [three](/en/news/story-3)`,
    "", "## What mattered", words(120), "", "## New and changed", words(30),
  ].join("\n");
  return body.replace(words(120), words(120 + 300 - countDigestWords(body)));
}

const llm = vi.fn(async () =>
  new Response(JSON.stringify({ choices: [{ message: { content: validBody() }, finish_reason: "stop" }], usage: {} }), { status: 200 })
);
vi.stubGlobal("fetch", llm);

function storedRow(week: string): WeeklyDigest {
  const at = new Date("2026-10-19T07:30:00Z");
  return { id: week, week, windowStart: at, windowEnd: at, content: `# ${week}\n\nThe ${week} lead. More.`, dataHash: "h", metadata: {}, generatedAt: at, createdAt: at, updatedAt: at };
}

/** The week the home card links, or null when the slot rendered the hero alone. */
async function cardWeek(): Promise<string | null> {
  const out = (await HomeInsightSlot({ lang: "en", children: "hero" })) as ReactElement<{ children: unknown[] }> | string;
  if (typeof out === "string") return null;
  const card = (out.props.children as ReactElement<{ digest: { week: string } }>[])[1];
  return card?.props.digest.week ?? null;
}

const cron = (query = "") =>
  cronGET(new Request(`http://localhost/api/cron/weekly-digest${query}`, { headers: { authorization: "Bearer fixture-secret" } }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("INSIGHTS_PREVIEW", "true");
  vi.stubEnv("CRON_SECRET", "fixture-secret");
  store.entries.clear();
  store.tagCalls.length = 0;
  store.fail.tag = false;
  db.rows.clear();
  db.rows.set(OLD_WEEK, storedRow(OLD_WEEK));
  repo.listDigests.mockClear();
  llm.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("#499 the home card's digest read is cached", () => {
  it("a second render within the window does not call listDigests again", async () => {
    expect(await cardWeek()).toBe(OLD_WEEK);
    expect(await cardWeek()).toBe(OLD_WEEK);
    expect(repo.listDigests).toHaveBeenCalledTimes(1);
    expect(repo.listDigests).toHaveBeenCalledWith(1);
  });

  it("a failed read is rethrown and not stored", async () => {
    repo.listDigests.mockRejectedValueOnce(new Error("connection reset"));
    await expect(cardWeek()).rejects.toThrow("connection reset");
    expect(await cardWeek()).toBe(OLD_WEEK);
    expect(repo.listDigests).toHaveBeenCalledTimes(2);
  });

  it("the tag the read is stored under is the tag the writer revalidates", () => {
    expect(WEEKLY_DIGEST_CACHE_TAG).toBe("weekly-digests");
  });
});

describe("#499 every digest write revalidates the tag", () => {
  it.each([
    { path: "GET /api/cron/weekly-digest (Monday cron, dispatch workflow)", query: "", preStored: false },
    { path: "GET /api/cron/weekly-digest?force=1 (replaces a stored week)", query: "?force=1", preStored: true },
  ])("$path", async ({ query, preStored }) => {
    if (preStored) db.rows.set(NEW_WEEK, storedRow(NEW_WEEK));
    const res = await cron(query);
    expect(await res.json()).toMatchObject({ success: true, status: "generated", week: NEW_WEEK });
    expect(store.tagCalls).toEqual(["weekly-digests"]);
  });

  it("a run that stores nothing (already stored, dry run) does not need to and does not revalidate", async () => {
    db.rows.set(NEW_WEEK, storedRow(NEW_WEEK));
    expect(await (await cron()).json()).toMatchObject({ status: "skipped" });
    expect(await (await cron("?dry_run=1&force=1")).json()).toMatchObject({ status: "dry-run" });
    expect(store.tagCalls).toEqual([]);
  });
});

describe("#499 the card shows the newest digest after a publish", () => {
  it("cached W42, then the cron stores W43: the next render reads W43", async () => {
    expect(await cardWeek()).toBe(OLD_WEEK);
    expect(await (await cron()).json()).toMatchObject({ status: "generated", week: NEW_WEEK });
    expect(await cardWeek()).toBe(NEW_WEEK);
    expect(repo.listDigests).toHaveBeenCalledTimes(2);
  });
});

describe("#499 a failed tag purge is reported, not thrown", () => {
  it("revalidateTag throws: generated, row stored, warned, flagged, alerted; the card keeps W42 for the window", async () => {
    const ALERT = "https://alerts.example.test/hook";
    vi.stubEnv("ALERT_WEBHOOK_URL", ALERT);
    const warn = vi.spyOn(loggers.api, "warn");
    expect(await cardWeek()).toBe(OLD_WEEK);
    store.fail.tag = true;

    const body = await (await cron()).json();

    expect(body).toMatchObject({ success: true, status: "generated", week: NEW_WEEK, revalidation_failed: true });
    expect(body.revalidation_failures).toEqual([expect.stringContaining("tag weekly-digests")]);
    expect(db.rows.has(NEW_WEEK)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "Weekly digest stored but page revalidation failed",
      expect.objectContaining({ week: NEW_WEEK, failed: [expect.stringContaining("tag weekly-digests")] })
    );
    // The route's existing alarm fires for the stored-but-unpurged run (the usage ledger may alert too).
    const alerts = llm.mock.calls
      .filter((c) => String(c[0]) === ALERT)
      .map((c) => String((c[1] as RequestInit).body))
      .filter((b) => b.includes("cache revalidation failed"));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("tag weekly-digests");
    // The bound: until the entry's 300 s window ends, the card still links the old week.
    expect(await cardWeek()).toBe(OLD_WEEK);
  });

  it("a purge that succeeds carries no revalidation_failed field", async () => {
    const body = await (await cron()).json();
    expect(body).toMatchObject({ status: "generated" });
    expect(body).not.toHaveProperty("revalidation_failed");
  });
});

describe("#499 an empty table caches null until the first publish", () => {
  it("no digest: no card; the cron stores W43: the card shows it, with revived dates", async () => {
    db.rows.clear();
    expect(await cardWeek()).toBeNull();
    expect(await cardWeek()).toBeNull();
    expect(repo.listDigests).toHaveBeenCalledTimes(1);
    expect(await (await cron()).json()).toMatchObject({ status: "generated", week: NEW_WEEK });
    expect(await cardWeek()).toBe(NEW_WEEK);
    // A cache hit is JSON; the row's dates come back as Dates.
    const hit = await loadLatestDigestCached();
    expect(repo.listDigests).toHaveBeenCalledTimes(2);
    expect(hit?.windowStart).toBeInstanceOf(Date);
    expect(hit?.generatedAt).toBeInstanceOf(Date);
  });
});
