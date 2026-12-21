import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #516 A3 — the primary pass sends a rotated query. The
 * call asked for `count = 2` plans, so the primary slot was `day * 2 mod G`.
 * With the vendor pass on (production), the second plan is dropped, so with an
 * even group count G (38 in production) only the even slots ever ran.
 * What: Walks consecutive UTC days through TavilySearchService with a stubbed
 * tool list and fetch, reads the group id each pass reports, and requires the
 * primary pass to reach every group within G days, for an even and an odd G.
 * The recency pass has its own fixed query since #516 PR 2, so it must report
 * no group id.
 * Test: `npx vitest run tests/unit/discovery-rotation-516.test.ts`.
 */

const toolNames = vi.hoisted(() => ({ list: [] as string[] }));

vi.mock("../../lib/services/discovery-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/services/discovery-queries")>()),
  loadTrackedToolNames: async () => toolNames.list,
}));

import { TavilySearchService } from "../../lib/services/tavily-search.service";

const DAY_MS = 86_400_000;
const START_MS = Date.UTC(2026, 11, 1, 6, 0, 0);

function groupsReachedBy(pass: "recency" | "primary", days: number) {
  return async (vendor: boolean): Promise<{ seen: Set<number>; groupCount: number }> => {
    const seen = new Set<number>();
    let groupCount = 0;
    for (let day = 0; day < days; day++) {
      vi.setSystemTime(START_MS + day * DAY_MS);
      await new TavilySearchService("test-key").searchAINews({
        topic: "news",
        includeRecentPass: true,
        vendorSupplementaryPass: vendor,
        days: 7,
        onPass: (name, _count, report) => {
          const id = report?.queryGroup;
          if (name !== pass || !id) return;
          const [index, total] = id.split("/").map(Number);
          seen.add(index);
          groupCount = total;
        },
      });
    }
    return { seen, groupCount };
  };
}

describe("tool query group rotation (#516)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ query: "q", results: [], response_time: 0.1 }),
    } as unknown as Response);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["even group count", 4 * 38],
    ["odd group count", 4 * 37],
  ])("primary reaches every query group and recency reports none within G days with the vendor pass on (%s)", async (_label, tools) => {
    toolNames.list = Array.from({ length: tools }, (_, i) => `Tool${String(i).padStart(3, "0")}`);
    const { seen, groupCount } = await groupsReachedBy("primary", tools / 4)(true);
    expect(groupCount).toBe(tools / 4);
    expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: groupCount }, (_, i) => i));
    expect((await groupsReachedBy("recency", 2)(true)).seen.size).toBe(0);
  });
});
