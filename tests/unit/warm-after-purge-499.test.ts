import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Warm the public pages after a cache purge (#499).
 *
 * Why: an admin or cron purge left the home and rankings pages cold until a
 * visitor paid the render. The warm must follow the purge, cover the shared
 * locale list, stay bounded and never fail the purge.
 * What: over a captured `after()` and a stubbed global fetch, each purge entry
 * point (`invalidateRankingsCache`, `invalidateArticleCache`, `GET
 * /api/revalidate`) queues its revalidations first and warms the 20 shared
 * paths only once the `after()` task runs. A rejected fetch or a throwing
 * `after()` leaves the purge successful and logs the failure. Timeouts,
 * concurrency and the one pre-purge retry hold their bounds, and the deploy
 * warm and the purge warm read one path list.
 * Test: `npx vitest run tests/unit/warm-after-purge-499.test.ts`.
 */

const order = vi.hoisted(() => [] as string[]);
const nextCache = vi.hoisted(() => ({
  revalidatePath: vi.fn((path: string) => {
    order.push(`purge ${path}`);
  }),
  revalidateTag: vi.fn((tag: string) => {
    order.push(`purge tag:${tag}`);
  }),
  unstable_cache: <T,>(fn: T) => fn,
}));
const afterTasks = vi.hoisted(() => ({ tasks: [] as (() => Promise<void>)[], throws: false }));

vi.mock("next/cache", () => nextCache);
vi.mock("server-only", () => ({}));
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (task: () => Promise<void>) => {
      if (afterTasks.throws) throw new Error("`after` was called outside a request scope");
      afterTasks.tasks.push(task);
    },
  };
});

import { NextRequest } from "next/server";
import { GET as revalidateGet } from "../../app/api/revalidate/route";
import { locales } from "../../i18n/config";
import { invalidateArticleCache, invalidateRankingsCache } from "../../lib/cache/invalidation.service";
import {
  PURGE_WARM_RETRY_DELAY_MS,
  PURGE_WARM_SETTLE_MS,
  predatesPurge,
  runPurgeWarm,
  schedulePurgeWarm,
  type PurgeWarmDeps,
} from "../../lib/cache/warm-after-purge";
import {
  WARM_CONCURRENCY,
  WARM_LOCALES,
  WARM_PATHS,
  fetchPage,
  warmTargets as sharedTargets,
  warmUrls,
} from "../../lib/cache/warm-pages.mjs";
import { warmTargets as deployTargets } from "../../scripts/lib/warm-after-deploy.mjs";

const ORIGIN = "https://aipowerranking.com";
const EXPECTED_URLS = locales.flatMap((l) => [`${ORIGIN}/${l}`, `${ORIGIN}/${l}/rankings`]);

let fetchMock: ReturnType<typeof vi.fn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

function okResponse() {
  return new Response("<html></html>", { status: 200, headers: { "x-vercel-cache": "MISS", "x-vercel-id": "iad1::iad1::a-1-2" } });
}

/** Runs every captured `after()` task, as Next does once the response closes. */
async function runAfterTasks() {
  const tasks = afterTasks.tasks.splice(0);
  for (const task of tasks) {
    order.push("after task starts");
    await task();
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  order.length = 0;
  afterTasks.tasks.length = 0;
  afterTasks.throws = false;
  nextCache.revalidatePath.mockClear();
  nextCache.revalidateTag.mockClear();
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", ORIGIN);
  fetchMock = vi.fn(async (url: string) => {
    order.push(`warm ${url}`);
    return okResponse();
  });
  vi.stubGlobal("fetch", fetchMock);
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Runs the after() tasks while advancing the settle and retry timers. */
async function flushWarm() {
  const done = runAfterTasks();
  await vi.advanceTimersByTimeAsync(PURGE_WARM_SETTLE_MS + PURGE_WARM_RETRY_DELAY_MS);
  await done;
}

describe("a purge triggers a warm of the shared paths, after the purge", () => {
  it.each([
    ["invalidateRankingsCache", () => invalidateRankingsCache()],
    ["invalidateArticleCache", () => invalidateArticleCache()],
    ["GET /api/revalidate", () => revalidateGet(new NextRequest(`http://localhost/api/revalidate?secret=s&path=/`))],
  ])("%s", async (_name, purge) => {
    vi.stubEnv("CRON_SECRET", "s");
    await purge();

    // The request itself makes no warm call; the warm waits for after().
    expect(fetchMock).not.toHaveBeenCalled();
    expect(afterTasks.tasks).toHaveLength(1);

    await flushWarm();
    const warmed = fetchMock.mock.calls.map((c) => c[0]);
    expect(warmed).toEqual(EXPECTED_URLS);

    // Every purge call comes before the after() task and every warm.
    const lastPurge = order.findLastIndex((e) => e.startsWith("purge "));
    const firstWarm = order.findIndex((e) => e.startsWith("warm "));
    expect(lastPurge).toBeGreaterThanOrEqual(0);
    expect(lastPurge).toBeLessThan(order.indexOf("after task starts"));
    expect(order.indexOf("after task starts")).toBeLessThan(firstWarm);
    // The warm GETs pages only; it never calls a purge route or purges again.
    expect(warmed.every((u) => !u.includes("/api/"))).toBe(true);
    expect(order.slice(firstWarm).some((e) => e.startsWith("purge "))).toBe(false);
  });

  it("schedules nothing outside Production", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    await invalidateRankingsCache();
    expect(afterTasks.tasks).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("a failed warm leaves the purge successful and is logged", () => {
  it("every warm request rejecting: purge succeeds, each failure is a WARM-FAILED warning", async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    const result = await invalidateRankingsCache();
    expect(result.success).toBe(true);
    expect(result.errors).toEqual([]);

    await flushWarm();
    const failed = warnSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("WARM-FAILED"));
    expect(failed).toHaveLength(EXPECTED_URLS.length);
    expect(failed[0]).toContain(`invalidateRankingsCache WARM-FAILED ${ORIGIN}/en error=TypeError: fetch failed`);
  });

  it("after() throwing (no request scope): purge succeeds and the skipped warm is logged", async () => {
    afterTasks.throws = true;
    const result = await invalidateArticleCache();
    expect(result.success).toBe(true);
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("invalidateArticleCache warm not scheduled"))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a non-2xx page is logged as a warning and does not stop the others", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/en") ? new Response("", { status: 503 }) : okResponse()
    );
    await invalidateRankingsCache();
    await flushWarm();
    expect(fetchMock).toHaveBeenCalledTimes(EXPECTED_URLS.length);
    const warned = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(`WARM ${ORIGIN}/en status=503`);
  });
});

describe("bounds", () => {
  it("a request that never answers is cut at the timeout", async () => {
    vi.useRealTimers();
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const started = Date.now();
    await expect(fetchPage("https://x/en", { timeoutMs: 50, userAgent: "t", fetchImpl: hang })).rejects.toThrow(
      /timed out|TimeoutError|aborted/i
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("the purge warm passes its timeout to every request", async () => {
    const seen: number[] = [];
    const deps = testDeps({ fetchOne: async (_u, t) => (seen.push(t), { status: 200, headers: {}, ms: 1 }) });
    await runPurgeWarm("t", 0, deps);
    expect(seen).toHaveLength(WARM_PATHS.length);
    expect(new Set(seen)).toEqual(new Set([deps.timeoutMs]));
  });

  it("never has more than WARM_CONCURRENCY requests in flight", async () => {
    vi.useRealTimers();
    let inFlight = 0;
    let peak = 0;
    const fetchOne = async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return { status: 200, headers: {}, ms: 2 };
    };
    const results = await warmUrls(sharedTargets(ORIGIN), fetchOne);
    expect(results).toHaveLength(20);
    expect(peak).toBe(WARM_CONCURRENCY);
  });

  it("a page served from its pre-purge entry is retried once, never more", async () => {
    const purgedAt = 1_000_000;
    let clock = purgedAt + 3000;
    const calls: string[] = [];
    const deps = testDeps({
      now: () => clock,
      fetchOne: async (url) => {
        calls.push(url);
        clock += 10;
        // /en keeps answering a 10-minute-old HIT, cached before the purge.
        const headers = url.endsWith("/en") ? { "x-vercel-cache": "HIT", age: "600" } : { "x-vercel-cache": "MISS" };
        return { status: 200, headers, ms: 10 };
      },
    });
    const lines = await runPurgeWarm("t", purgedAt, deps);
    expect(calls.filter((u) => u === `${ORIGIN}/en`)).toHaveLength(2);
    expect(calls).toHaveLength(WARM_PATHS.length + 1);
    expect(lines[0]).toMatch(/predates-purge$/);
    expect(deps.warn).toHaveBeenCalledWith(lines[0]);
  });

  it("predatesPurge flags only a HIT older than the purge", () => {
    const at = 10_000;
    const r = (cache: string, age: string) => ({ url: "u", status: 200, headers: { "x-vercel-cache": cache, age }, ms: 1, at });
    expect(predatesPurge(r("HIT", "60"), 5_000)).toBe(true);
    expect(predatesPurge(r("HIT", "5"), 5_000)).toBe(false);
    expect(predatesPurge(r("STALE", "600"), 5_000)).toBe(false);
    expect(predatesPurge(r("MISS", "0"), 5_000)).toBe(false);
  });
});

describe("one shared path list", () => {
  it("covers home and rankings in every configured locale", () => {
    expect(WARM_LOCALES).toEqual([...locales]);
    expect(WARM_PATHS).toEqual(locales.flatMap((l) => [`/${l}`, `/${l}/rankings`]));
  });

  it("the deploy warm and the purge warm request the same URLs", async () => {
    const purgeUrls: string[] = [];
    await runPurgeWarm(
      "t",
      0,
      testDeps({ fetchOne: async (u) => (purgeUrls.push(u), { status: 200, headers: {}, ms: 1 }) })
    );
    expect(deployTargets(ORIGIN)).toEqual(sharedTargets(ORIGIN));
    expect(purgeUrls).toEqual(deployTargets(ORIGIN));
  });

  it("schedulePurgeWarm warms siteOrigin()", async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://staging.example/");
    schedulePurgeWarm("t");
    await flushWarm();
    expect(fetchMock.mock.calls[0][0]).toBe("https://staging.example/en");
  });
});

function testDeps(overrides: Partial<PurgeWarmDeps>): PurgeWarmDeps {
  return {
    env: "production",
    origin: ORIGIN,
    schedule: () => {},
    fetchOne: async () => ({ status: 200, headers: {}, ms: 1 }),
    timeoutMs: 8000,
    sleep: async () => {},
    now: () => 0,
    info: vi.fn(),
    warn: vi.fn(),
    ...overrides,
  };
}
