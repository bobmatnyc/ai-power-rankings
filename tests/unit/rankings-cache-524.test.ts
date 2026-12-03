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
 *   must be the full board, and no empty entry may be stored.
 * Test: `npx vitest run tests/unit/rankings-cache-524.test.ts`. No network.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => {
  const entries = new Map<string, { body: string; tags: string[] }>();
  return {
    entries,
    revalidateTag: (tag: string) => {
      for (const [key, entry] of entries) if (entry.tags.includes(tag)) entries.delete(key);
    },
    // Like Next: JSON-stored, keyed by key parts plus arguments; a rejection is never stored.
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

const loader = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../../lib/rankings/current-rankings", () => ({ loadCurrentRankings: loader.load }));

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
  loader.load.mockReset();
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
