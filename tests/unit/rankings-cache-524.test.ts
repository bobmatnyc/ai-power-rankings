/**
 * #524: the page board read is cached across requests under the `rankings` tag, and never caches a failure.
 *
 * Why: a cache-MISS render of `/en` re-read the board from Neon every time. One shared
 *   data-cache entry per board lets the ISR regenerations of every locale and region reuse
 *   one read. #198: a failed or empty read must never be stored and then served as an
 *   empty top list.
 * What: `next/cache` is replaced by a store that behaves like `unstable_cache`: it keeps
 *   whatever the function resolves, under its key parts and arguments, with its tags, never
 *   keeps a rejection, and `revalidateTag` drops every entry carrying the tag.
 *   `loadCurrentRankings` is a stub. The reads go through `loadCurrentRankingsCached`.
 *   The error arm (Fail-Open Check) reads once while the database fails, throws, or
 *   answers no snapshot or an empty board, then once after it recovers: the second read
 *   must be the full board, and no empty entry may be stored. The store also models Next's
 *   300 s TTL and stale-on-error: an expired entry whose re-read throws or reads empty is
 *   served as is, and the read logs one `cached: false` warning with its cause.
 * Test: `npx vitest run tests/unit/rankings-cache-524.test.ts`. No network.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => {
  const entries = new Map<string, { body: string; tags: string[]; storedAt: number }>();
  const clock = { now: 0 };
  return {
    entries,
    clock,
    revalidateTag: (tag: string) => {
      for (const [key, entry] of entries) if (entry.tags.includes(tag)) entries.delete(key);
    },
    // Like Next: JSON-stored, keyed by key parts plus arguments; a rejection is never stored.
    // #524: an entry older than `revalidate` seconds is re-read; if that read rejects, the old
    // value is served and kept (next/dist/server/web/spec-extension/unstable-cache.js:166-190).
    unstable_cache:
      <A extends unknown[], R>(
        fn: (...args: A) => Promise<R>,
        keyParts: string[],
        options: { tags?: string[]; revalidate?: number } = {}
      ) =>
      async (...args: A): Promise<R> => {
        const key = `${keyParts.join(",")}-${JSON.stringify(args)}`;
        const hit = entries.get(key);
        const ttlMs = (options.revalidate ?? Infinity) * 1000;
        if (hit && clock.now - hit.storedAt < ttlMs) return JSON.parse(hit.body) as R;
        let result: R;
        try {
          result = await fn(...args);
        } catch (error) {
          if (hit) return JSON.parse(hit.body) as R;
          throw error;
        }
        entries.set(key, { body: JSON.stringify(result), tags: options.tags ?? [], storedAt: clock.now });
        return result;
      },
  };
});
vi.mock("next/cache", () => ({ unstable_cache: store.unstable_cache, revalidateTag: store.revalidateTag, revalidatePath: () => {} }));

const loader = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../../lib/rankings/current-rankings", () => ({ loadCurrentRankings: loader.load }));

import { loggers } from "../../lib/logger";
import { loadCurrentRankingsCached, RANKINGS_CACHE_TAG } from "../../lib/rankings/cached-current-rankings";

function board(n: number) {
  return {
    list: "harness",
    snapshot: {
      id: "harness-2026-12",
      period: "2026-12",
      algorithm_version: "8.1",
      is_current: true,
      published_at: new Date("2026-12-01T00:00:00.000Z"),
      created_at: new Date("2026-11-30T00:00:00.000Z"),
      updated_at: new Date("2026-12-01T00:00:00.000Z"),
      data: [],
    },
    rankings: Array.from({ length: n }, (_, i) => ({ rank: i + 1, tool: { id: `t${i}`, slug: `t${i}`, name: `Tool ${i}` } })),
    metricRowCount: 0,
  };
}

beforeEach(() => {
  store.entries.clear();
  store.clock.now = 0;
  loader.load.mockReset();
  vi.restoreAllMocks();
});

describe("#524 the cached board read", () => {
  it("serves the second read from the cache, with the snapshot dates as Dates", async () => {
    loader.load.mockResolvedValue(board(3));
    await loadCurrentRankingsCached("harness");
    const second = await loadCurrentRankingsCached("harness");
    expect(loader.load).toHaveBeenCalledTimes(1);
    expect(second!.rankings).toEqual(board(3).rankings);
    expect(second!.snapshot.published_at).toBeInstanceOf(Date);
    expect(second!.snapshot.published_at!.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(second!.snapshot.created_at.toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });

  it("stores the entry under the rankings tag, which the purge service clears", async () => {
    const { CACHE_TAGS } = await import("../../lib/cache/invalidation.service");
    expect(RANKINGS_CACHE_TAG).toBe(CACHE_TAGS.RANKINGS);
    loader.load.mockResolvedValue(board(3));
    await loadCurrentRankingsCached("harness");
    expect([...store.entries.values()].map((e) => e.tags)).toEqual([[RANKINGS_CACHE_TAG]]);
    loader.load.mockResolvedValue(board(4));
    store.revalidateTag(RANKINGS_CACHE_TAG);
    expect((await loadCurrentRankingsCached("harness"))!.rankings).toHaveLength(4);
    expect(loader.load).toHaveBeenCalledTimes(2);
  });

  it("keys each list and the open-weight view apart, and passes the loader the caller's arguments", async () => {
    loader.load.mockImplementation(async () => board(2));
    await loadCurrentRankingsCached("harness");
    await loadCurrentRankingsCached("model");
    await loadCurrentRankingsCached("model", { openWeightOnly: true });
    expect(loader.load.mock.calls).toEqual([["harness"], ["model"], ["model", { openWeightOnly: true }]]);
    expect(store.entries.size).toBe(3);
  });
});

describe("#524 error arm: a failed or empty read is never cached (#198)", () => {
  const failures = {
    "the database read throws": () => loader.load.mockRejectedValueOnce(new Error("fixture: neon unavailable")),
    "no current snapshot is read": () => loader.load.mockResolvedValueOnce(null),
    "the board reads empty": () => loader.load.mockResolvedValueOnce(board(0)),
  };

  for (const [name, fail] of Object.entries(failures)) {
    it(`${name}: the failure is returned as before, and the next read is the full board`, async () => {
      fail();
      loader.load.mockResolvedValue(board(3));
      const first = loadCurrentRankingsCached("harness");
      if (name === "the database read throws") await expect(first).rejects.toThrow("fixture: neon unavailable");
      else expect((await first)?.rankings ?? []).toEqual([]);
      expect(store.entries.size).toBe(0);

      const second = await loadCurrentRankingsCached("harness");
      expect(second!.rankings).toHaveLength(3);
      expect(loader.load).toHaveBeenCalledTimes(2);
    });
  }
});

describe("#524 stale-on-error: an expired entry and a failed or empty read", () => {
  /** The fields of each `cached: false` warning (tests run with LOG_LEVEL=silent, so not console). */
  function uncachedWarnings(warn: { mock: { calls: unknown[][] } }) {
    return warn.mock.calls
      .map(([, fields]) => (fields ?? {}) as Record<string, unknown>)
      .filter((fields) => fields["cached"] === false);
  }

  const failures = {
    error: () => loader.load.mockRejectedValueOnce(new Error("fixture: neon unavailable")),
    empty: () => loader.load.mockResolvedValueOnce(board(0)),
  };

  for (const [cause, fail] of Object.entries(failures)) {
    it(`cause ${cause}: serves the old board, logs one warning, and stores nothing new`, async () => {
      loader.load.mockResolvedValueOnce(board(3));
      await loadCurrentRankingsCached("harness");
      const stored = [...store.entries.values()][0]!;

      store.clock.now = 301_000;
      fail();
      const warn = vi.spyOn(loggers.ranking, "warn");
      const served = await loadCurrentRankingsCached("harness");

      expect(loader.load).toHaveBeenCalledTimes(2);
      expect(served!.rankings).toEqual(board(3).rankings);
      expect([...store.entries.values()]).toEqual([stored]);
      const warnings = uncachedWarnings(warn);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ list: "harness", cause, cached: false });
      if (cause === "error") expect(warnings[0]!["error"]).toBe("fixture: neon unavailable");
      else expect(warnings[0]).not.toHaveProperty("error");
      expect(JSON.stringify(warnings[0])).not.toContain("    at ");
    });
  }
});
