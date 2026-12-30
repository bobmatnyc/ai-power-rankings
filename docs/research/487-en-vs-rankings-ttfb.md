# #487: why /en field TTFB (p75 3.36 s) exceeds /en/rankings (0.48 s)

Read at main 54806fd1. Static read only: no build, no `.next` (absent), no DB, no prod requests.

## Conclusion

The two routes have the same server configuration. Route config does not explain the gap. Nothing in `/en` forces dynamic rendering that `/en/rankings` avoids. The gap is cold ISR renders plus the `/` redirect, both traffic effects.

## Side-by-side

| Item | `/en` (`app/[lang]/page.tsx`) | `/en/rankings` (`app/[lang]/rankings/page.tsx`) |
|---|---|---|
| `revalidate` | 300 (page.tsx:47) | 300 (rankings/page.tsx:16) |
| `generateStaticParams` | `[]` (page.tsx:50-52) | `[]` (rankings/page.tsx:17-19) |
| `dynamic`, `fetchCache`, `runtime`, `preferredRegion` | none | none |
| `headers()`, `cookies()`, `searchParams` | none | none |
| DB read at render | `loadCurrentRankings()` (page.tsx:143, 155) | `loadListBoard()` -> `loadCurrentRankings()` (list-board.ts:34-37) |
| Extra reads | `HomeInsightSlot` reads `listDigests(1)` only if `INSIGHTS_PREVIEW=true` (home-insight-card.tsx:73-79) | `isRankingListVisible`, nav list reads (ranking-list-page.tsx:68, 178-180) |
| Layout | shared `app/[lang]/layout.tsx`: static categories, dictionary, no auth call | same |
| Middleware | same function; no `/en`-only branch | same |

Both routes are ISR with empty `generateStaticParams`, so each locale renders on its first request after a deploy or eviction (comment at page.tsx:48-49). `dynamicParams` is the default, so this is on-demand ISR, not build-time static.

No `force-dynamic` exists on either route or their layouts. The `force-dynamic` hits under `app/[lang]` are contact, admin and RSS routes only. `app/layout.tsx` and `app/[lang]/layout.tsx` have no route segment config. `vercel.json` has crons only; no `regions` or `functions` entry.

## Middleware

`middleware.ts` runs for both paths. The chain is urlTableRedirect, searchKeyRedirect, heldSourceRewrite, openWeightRewrite, harnessCategoryRewrite, rootLocaleRedirect. Only `rootLocaleRedirect` is path-specific, and it matches `/` exactly. `needsClerk()` is false for `/en` and `/en/rankings`, so Clerk is skipped on both (lib/route-access.ts:176-191). No Clerk or auth call exists in the layout or page of either route.

## Likely causes (inferred; not measurable without field data)

1. **Cold ISR renders on the landing page.** On a miss or expiry, a render does the shared DB path: `loadCurrentRankings` makes one snapshot read, then `formatRanking` runs per entry and calls `toolsRepo.findById` or `findBySlug` (current-rankings.ts:93, 184-188). That is N+1 reads, issued with `Promise.all` and not batched. Add Neon cold-connection cost. This is the identical cost on `/en/rankings`, but `/en` is the entry page and gets the cold hits: n=31 is low traffic, with a 300 s window per locale entry and a fresh entry after every deploy. A p75 of 3.36 s over 31 samples is consistent with a handful of regenerations. `/en/rankings` is mostly reached after `/en` has warmed the DB path and its own entry. This is a hypothesis; the repo cannot show the cache hit ratio. The Vercel `x-vercel-cache` header per request would confirm it.
2. **The `/` -> `/en` hop is counted in landing TTFB.** The bare-domain visit is a 307 from middleware (root-locale-redirect.ts:19-26), then a second request for `/en`. The web-vitals TTFB is measured from navigation start, so redirect time adds to the `/en` figure. It is cheap now (edge, no function), but it is a second round trip with a cold TLS and DNS connection on first visit. `/en/rankings` is mostly reached by in-app navigation or direct links with no hop. The 307 is also not cacheable as 301/308.

## Smallest fix

The route is already ISR. The fix is to stop the `/en` render from being cold:

- Return `[{ lang: "en" }]` from `generateStaticParams` in `app/[lang]/page.tsx:50-52`, so `/en` prerenders at build (and from the build cache) instead of on first request.
- Risk: the comment at page.tsx:48-49 says that at build `getDb()` is null, so `readHomeRankings` would throw and fail the build, or cache an empty page. Without a DB at build, the fix needs either a build-time DB, or a guard that skips prerender when the DB is unavailable. Do not ship the plain change without that guard; it can cache an empty top 3.
- Lower-risk alternative: keep on-demand ISR and warm `/en` after deploy and after each regeneration (a cron or deploy-hook GET of `/en`), and raise `revalidate` for `/en` (for example 3600, with `revalidatePath` on ranking changes) so fewer requests land on a cold entry. No code risk; it hides cold renders but does not remove them.
- Independent speedup: batch the N+1 in `formatRanking` (one `inArray` read for tool ids). It shortens every cold render on both routes.

## Verification still needed (not done here)

- Build output route table (`○`, `●`, `ƒ`) for `/[lang]` and `/[lang]/rankings`; no build was run and `.next` is absent.
- `x-vercel-cache` (HIT, STALE, MISS, PRERENDER) for `/en` field requests, to confirm cause 1.
- Whether `INSIGHTS_PREVIEW` is `true` in production; if so `/en` has one more DB read than `/en/rankings`.

## Data fetch and caching trace (#499)

Read at main 6c1ee14. Static read plus 4 plain curls to prod (no DB, no env).

### Data calls per render

| Route | Call | file:line | Queries | Order |
|---|---|---|---|---|
| `/en` | `readHomeRankings` -> `loadCurrentRankings()` | app/[lang]/page.tsx:143,155 | 1 snapshot select (rankings-repository `getCurrentRankings`) + one `findById` per snapshot entry (`findBySlug` on miss) | snapshot first, then `Promise.all` over entries (current-rankings.ts:93, 184-188) |
| `/en` | `getDictionary`, layout `STATIC_CATEGORIES` | page.tsx:182, layout.tsx:72-77 | none (static) | - |
| `/en` | `HomeInsightSlot` | components/insights/home-insight-card.tsx | `listDigests(1)` only when `INSIGHTS_PREVIEW=true` | after the board |
| `/en/rankings` | `loadListBoard("harness")` | ranking-list-page.tsx:178-180 | same snapshot + N entry lookups as `/en` | `Promise.all` with the next row |
| `/en/rankings` | `visibleRankingLists()` -> `isModelPageVisible()` -> `loadListBoard("model")` | model-page-visibility.ts:23-47 | a second full board: model snapshot + N entry lookups + `findColumnStatuses` | parallel with the harness board |

No call uses `unstable_cache`, `fetch` cache tags or a `cache()` that persists past one render. `loadListBoard` uses React `cache()` (list-board.ts:46), which only dedupes inside one render. Only `getCategoriesWithCounts` (categories.ts:104) and the content loader use `unstable_cache`, and neither route calls them. Persistence comes only from the page-level ISR (`revalidate = 300`).

### Result: render cost does not explain the gap

`/en/rankings` does MORE work per regeneration than `/en` (two boards plus a status read, against one board). A cold `/en/rankings` render is at least as slow as a cold `/en`. Per-render cost cannot make `/en` the slow route.

### Purges

Callers: `invalidateArticleCache` (daily-news cron after any ingest, admin article routes; invalidation.service.ts:106-135) and `invalidateRankingsCache` (regenerate-rankings cron, admin set-current, publish-active; rankingsPagePaths at invalidation.service.ts:42-55). Both purge `revalidatePath('/', 'layout')`, which reaches every page under the root layout, so `/en` and `/en/rankings` are purged together. No cron purges `/en` and spares `/en/rankings`. After a purge, both pages take one cold render on their next request. Cron frequency is low (daily-news 06:00 UTC, others monthly or weekly), so purges are a minor cause.

### Prerender

`generateStaticParams` returns [] on both (page.tsx:50-52, rankings/page.tsx:17-19), so neither is built at build time; each is rendered on demand once per deploy and per eviction, per region cache.

### Live headers (iad1, 20 s apart)

| Route | Request | x-vercel-cache | age | TTFB |
|---|---|---|---|---|
| `/en` | 1 | STALE | 432 | 0.26 s |
| `/en` | 2 | HIT | 19 | 0.16 s |
| `/en/rankings` | 1 | STALE | 1612 | 0.21 s |
| `/en/rankings` | 2 | HIT | 19 | 0.15 s |

Both serve `x-nextjs-prerender: 1`, `x-nextjs-stale-time: 300`. Both behave as stale-while-revalidate. A STALE response is served from cache while a background render runs, so a visitor sees the cold cost only when the entry is absent (MISS) in that region.

### Named cause (ranked)

1. **Cold regional cache entries (MISS) on `/en`, a low-traffic-per-region entry page.** ISR caches are per region; `/en` is hit first and from more regions, so more field samples land on a region's first MISS (a full snapshot + N+1 + Neon cold connect, seconds). Confidence: medium. Evidence: identical config and symmetric purges (above), `/en/rankings` doing more work yet showing 0.48 s, and both routes fast on HIT/STALE in iad1. Not proven: the field cache status is not in this repo.
2. **The 307 from `/` is included in `/en` TTFB** (root-locale-redirect.ts:19-26). Confidence: low-medium; adds roughly one round trip, not seconds.

### Fix plan (smallest first)

1. Measure: add `x-vercel-cache` and region to the field TTFB beacon (or read Vercel runtime logs split by cache status). Risk: none. Verifies cause 1: `/en` MISS share and MISS TTFB by region.
2. Warm `/en` and `/en/rankings` in the regions that get traffic after each deploy and each purge (post-deploy GET, plus a GET after `invalidate*Cache`). Risk: low, extra function runs. Test: 7-day p75 <= 0.8 s with n >= 30, plus curl probes from iad1 and a non-US region (for example fra1 or sin1 via a probe service) showing HIT or STALE on first request.
3. Make the cold render cheap: replace the per-entry `findById` loop in `formatRanking` (current-rankings.ts:184-188) with one `findByIds` (tools.repository.ts:127) and wrap `loadCurrentRankings` in `unstable_cache` (tag `rankings`, revalidate 300) so a cold page render reuses the data cache. Risk: medium, shared with `/api/rankings`; the tag must stay in the existing purges. Test: existing `home-live-rankings-192` and `rankings-per-list-read-186` unit tests, plus the 7-day p75 and the two-region probe.
