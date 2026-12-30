# Field TTFB beacon (#499)

The free substitute for Speed Insights field TTFB. Owner ruling on #499: "Build the free beacon". One endpoint, one table, no Speed Insights or Observability change.

## What is measured

| Field | Source | Notes |
|---|---|---|
| `route` | `new URL(navigationEntry.name).pathname` in the browser | Path only. No query string or fragment; at most 200 characters. |
| `ttfb_ms` | `responseStart - startTime` of the `PerformanceNavigationTiming` entry | The web-vitals TTFB for a page that was not prerendered. It includes redirects, DNS, connection and server time, so the `/` to `/en` redirect counts toward `/en`. 0 to 60000. |
| `cache_status` | Server, from the page's render time and the beacon's arrival time | `miss`, `cached` or `unknown`; see below. |
| `country` | `x-vercel-ip-country` request header on the beacon | Two letters, or null. |
| `edge_region` | First segment of `x-vercel-id` on the beacon (`fra1::iad1::...`) | The edge region that received the beacon, which is the region that served the page moments earlier. Null when the header is missing or malformed. |
| `created_at` | Database `now()` | |

No IP address, user id, cookie, user agent, referrer or query string is stored. The endpoint reads only the two geo headers.

### Cache status

The browser cannot read `x-vercel-cache` for its own document, and Vercel does not put the cache status in `Server-Timing`. The root layout embeds `Date.now()` at render time; for an ISR page that value is cached with the HTML. The beacon sends it as `renderedAt`, plus `sinceNavMs`, the browser's monotonic time from navigation start to the send. The server computes navigation start as `receivedAt - sinceNavMs`, so only server clocks are compared:

- `miss`: rendered at or after navigation start, less 5 s for beacon transit. Vercel MISS, or a dynamic render.
- `cached`: rendered earlier. Vercel HIT, STALE or PRERENDER; the three cannot be told apart this way.
- `unknown`: no render time, or a render time after the beacon arrived.

A cached document rendered less than about 5 s before the navigation is counted as `miss`. With `revalidate = 300` that is rare.

## Excluded page views

The browser sends nothing for: `navigator.webdriver`, `document.prerendering`, a prerendered page activated later (`activationStart > 0`), navigation types other than `navigate` and `reload`, a document from the browser cache (`deliveryType === "cache"`), and a user agent matching a bot pattern. Next.js link prefetches run no page script, so they never send. Development builds send nothing.

## Abuse limits

`POST /api/public/field-ttfb` accepts POST only. Body at most 512 bytes (413). Unknown fields, bad types and out-of-range values get 400. Each server instance writes at most 30 rows per minute (429 beyond). A database failure gets 503. No bad input reaches the database.

Only Production writes rows. When `VERCEL_ENV` is not `production` (preview, development, unset), the endpoint answers 204 without a write and without spending a rate-limit slot.

The data is self-reported. `ttfb_ms`, the route and the render timing behind `cache_status` come from the browser, so a client can forge any in-range value, up to the 30-rows-per-minute-per-instance cap. Only `country` and `edge_region` come from Vercel's headers. Read the figures as indicative, and check outliers against a curl probe.

## Retention

Keep 90 days. Rows older than that are prunable. The prune job is not built yet. When one is needed:

```sql
DELETE FROM field_ttfb_beacons WHERE created_at < now() - interval '90 days';
```

## p75 TTFB per route, country and cache status

Seven-day window, groups with fewer than 30 samples dropped (the #499 criterion is n >= 30). Change the interval or remove `HAVING` as needed.

```sql p75
SELECT
  route,
  country,
  cache_status,
  count(*) AS n,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY ttfb_ms) AS p75_ttfb_ms
FROM field_ttfb_beacons
WHERE created_at >= now() - interval '7 days'
  AND route IN ('/en', '/en/rankings')
GROUP BY route, country, cache_status
HAVING count(*) >= 30
ORDER BY route, country, cache_status;
```

To group by edge region instead, replace `country` with `edge_region` in the select list and the `GROUP BY`. For the MISS share by region: `count(*) FILTER (WHERE cache_status = 'miss')::float / count(*)` grouped by `route, edge_region`.

### p75 by route prefix

`route` holds the raw path, so `/en/tools/cursor` and `/en/tools/claude-code` are separate groups and each rarely reaches n >= 30. This variant folds any path deeper than two segments into its two-segment prefix (`/en/tools/cursor` becomes `/en/tools/*`). `/en` and `/en/rankings` stay as they are.

```sql p75-prefix
SELECT
  regexp_replace(route, '^(/[^/]+/[^/]+)/.+$', '\1/*') AS route_group,
  country,
  cache_status,
  count(*) AS n,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY ttfb_ms) AS p75_ttfb_ms
FROM field_ttfb_beacons
WHERE created_at >= now() - interval '7 days'
GROUP BY route_group, country, cache_status
HAVING count(*) >= 30
ORDER BY route_group, country, cache_status;
```

Test: `tests/unit/field-ttfb-route-499.test.ts` runs the `p75` and `p75-prefix` blocks on seeded rows.
