/**
 * The newest stored weekly digest, cached across requests for the home page card (#499).
 *
 * Why: #499: with `INSIGHTS_PREVIEW` on, every render of `/<lang>` read `listDigests(1)`
 *   from Neon, adding a database round trip to each cache-MISS home render in each locale
 *   and region. One shared data-cache entry costs one read per window.
 * What: `loadLatestDigestCached()` is `listDigests(1)[0] ?? null` through `unstable_cache`,
 *   tagged `WEEKLY_DIGEST_CACHE_TAG` and kept for the home page's 300 s ISR window. The only
 *   digest writer, `generateWeeklyDigest`, revalidates the tag after it stores a row. A read
 *   that throws is rethrown and not stored. The row's dates come back as `Date`s.
 * Test: `tests/unit/home-digest-cache-499.test.tsx`.
 */
import { unstable_cache } from "next/cache";
import type { WeeklyDigest } from "@/lib/db/schema";
import { listDigests } from "@/lib/services/weekly-digest.repository";

/** #499: the data-cache tag of the latest-digest read; every digest write revalidates it. */
export const WEEKLY_DIGEST_CACHE_TAG = "weekly-digests";

/** #499: `app/[lang]/page.tsx`'s `revalidate`; the card is no staler than the page around it. */
const LATEST_DIGEST_CACHE_SECONDS = 300;

const readLatestCached = unstable_cache(
  async (): Promise<WeeklyDigest | null> => (await listDigests(1))[0] ?? null,
  ["latest-weekly-digest", "v1"],
  { revalidate: LATEST_DIGEST_CACHE_SECONDS, tags: [WEEKLY_DIGEST_CACHE_TAG] }
);

/** The newest stored digest, or null when none is stored; same errors as `listDigests`. */
export async function loadLatestDigestCached(): Promise<WeeklyDigest | null> {
  const row = await readLatestCached();
  if (!row) return null;
  // #499: a cached entry is JSON; the timestamps are revived so the row keeps its type.
  return {
    ...row,
    windowStart: new Date(row.windowStart),
    windowEnd: new Date(row.windowEnd),
    generatedAt: new Date(row.generatedAt),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}
