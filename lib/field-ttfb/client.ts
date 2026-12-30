/**
 * Field TTFB beacon, browser side (#499).
 *
 * Why: `/en` field TTFB p75 was 3.36 s and the free plan cannot read Speed Insights field
 *   data. One small beacon per real page view measures it, without a dependency and
 *   without delaying rendering.
 * What: `buildBeaconPayload` reads the navigation entry. TTFB is
 *   `responseStart - startTime` (startTime is 0 for a navigation), the web-vitals TTFB
 *   definition for a page that was not prerendered: it includes redirects, DNS,
 *   connection and server time, so the `/` -> `/en` redirect counts toward `/en`.
 *   It returns null for a webdriver browser, a prerendered or prerendering document,
 *   a back/forward or browser-cache document, a bot user agent and an out-of-range
 *   value. `installFieldTtfbBeacon` sends once with `navigator.sendBeacon`, on a task
 *   after `load`, or on `pagehide` if the page leaves first. A remount in the same
 *   document (a language switch, React strict mode) never sends a second one.
 * Test: `tests/unit/field-ttfb-beacon-499.test.ts`.
 */

import { FIELD_TTFB_ENDPOINT, type FieldTtfbPayload, MAX_TTFB_MS, isStorableRoute } from "./payload";

/** The `PerformanceNavigationTiming` fields the beacon reads. */
export interface NavigationEntryLike {
  name: string;
  type: string;
  startTime: number;
  responseStart: number;
  activationStart?: number;
  deliveryType?: string;
}

export interface BeaconEnvironment {
  navigationEntry: NavigationEntryLike | undefined;
  webdriver: boolean | undefined;
  prerendering: boolean | undefined;
  userAgent: string;
  /** Server epoch ms when the HTML was rendered; undefined when the page has none. */
  renderedAt: number | undefined;
  /** `performance.now()` at send time. */
  nowMs: number;
}

/** The parts of `window` the beacon touches, so tests pass a plain object. */
export interface BeaconWindow {
  document: { readyState: string; prerendering?: boolean };
  navigator: { userAgent: string; webdriver?: boolean; sendBeacon?: (url: string, data: string) => boolean };
  performance: { getEntriesByType(type: string): unknown[]; now(): number };
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  setTimeout(handler: () => void, ms?: number): unknown;
}

const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|monitor/i;
// back_forward and prerender are not a server response for this view.
const MEASURED_TYPES = new Set(["navigate", "reload"]);

/** The payload for this page view, or null when it must not be sent. */
export function buildBeaconPayload(env: BeaconEnvironment): FieldTtfbPayload | null {
  const entry = env.navigationEntry;
  if (!entry || env.webdriver || env.prerendering || BOT_UA.test(env.userAgent)) return null;
  if ((entry.activationStart ?? 0) > 0 || !MEASURED_TYPES.has(entry.type) || entry.deliveryType === "cache") {
    return null;
  }
  if (!(entry.responseStart > 0)) return null;
  const ttfbMs = Math.round(entry.responseStart - entry.startTime);
  if (!(ttfbMs >= 0 && ttfbMs <= MAX_TTFB_MS)) return null;

  let route: string;
  try {
    route = new URL(entry.name).pathname;
  } catch {
    return null;
  }
  if (!isStorableRoute(route)) return null;

  const payload: FieldTtfbPayload = { route, ttfbMs };
  if (typeof env.renderedAt === "number" && Number.isInteger(env.renderedAt) && env.nowMs >= 0) {
    payload.renderedAt = env.renderedAt;
    payload.sinceNavMs = Math.round(env.nowMs - entry.startTime);
  }
  return payload;
}

// #499: a language switch remounts the [lang] root layout without a new document, so the
// sent flag, and the render time of the HTML that was measured, belong to the document.
const beaconByDocument = new WeakMap<object, { renderedAt: number | undefined; sent: boolean }>();

/**
 * Sends at most one beacon for this document, however often it is installed. Returns a
 * cleanup that removes the listeners; a later install in the same document takes over an
 * unsent beacon.
 */
export function installFieldTtfbBeacon(win: BeaconWindow, renderedAt: number | undefined): () => void {
  const beacon = beaconByDocument.get(win.document) ?? { renderedAt, sent: false };
  beaconByDocument.set(win.document, beacon);
  if (beacon.sent) return () => {};

  let removed = false;
  const send = () => {
    if (removed || beacon.sent) return;
    beacon.sent = true;
    cleanup();
    const payload = buildBeaconPayload({
      navigationEntry: win.performance.getEntriesByType("navigation")[0] as NavigationEntryLike | undefined,
      webdriver: win.navigator.webdriver,
      prerendering: win.document.prerendering,
      userAgent: win.navigator.userAgent,
      renderedAt: beacon.renderedAt,
      nowMs: win.performance.now(),
    });
    if (payload && typeof win.navigator.sendBeacon === "function") {
      // #499: a refused beacon (quota, policy, a throwing polyfill) is dropped; it never throws.
      try {
        win.navigator.sendBeacon(FIELD_TTFB_ENDPOINT, JSON.stringify(payload));
      } catch {
        // Nothing to do: the page view is simply not measured.
      }
    }
  };
  // A task after load, so the send never competes with load handlers or rendering.
  const onLoad = () => {
    win.setTimeout(send, 0);
  };
  const cleanup = () => {
    win.removeEventListener("load", onLoad);
    win.removeEventListener("pagehide", send);
  };

  if (win.document.readyState === "complete") onLoad();
  else win.addEventListener("load", onLoad);
  win.addEventListener("pagehide", send);
  return () => {
    removed = true;
    cleanup();
  };
}
