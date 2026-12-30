/**
 * #499: the field TTFB beacon payload — what the browser sends and what the endpoint accepts.
 *
 * Why: Speed Insights field data needs a paid plan, so a free beacon reports `/en` field
 *   TTFB. The payload is the contract between an untrusted client and a public write
 *   endpoint: it must carry only a path and timings, and reject anything else.
 * What: `parseBeaconPayload` accepts a good body and rejects bad types, out-of-range
 *   numbers, query strings, oversize routes and unknown fields. `buildBeaconPayload`
 *   derives the route and TTFB from a navigation entry and returns null for webdriver,
 *   prerendered, bfcache/back-forward, browser-cache and bot-UA navigations.
 *   `installFieldTtfbBeacon` sends one beacon after load (or on pagehide), never two, and
 *   never on a webdriver page; a remount in the same document does not send again. No DOM: a plain object stands in for `window`.
 * Test: `npx vitest run tests/unit/field-ttfb-beacon-499.test.ts`.
 */

import { describe, expect, it, vi } from "vitest";
import {
  type BeaconWindow,
  type NavigationEntryLike,
  buildBeaconPayload,
  installFieldTtfbBeacon,
} from "../../lib/field-ttfb/client";
import {
  FIELD_TTFB_ENDPOINT,
  MAX_BODY_BYTES,
  MAX_ROUTE_LENGTH,
  parseBeaconPayload,
} from "../../lib/field-ttfb/payload";

const RENDERED_AT = 1_790_000_000_000;

const GOOD = { route: "/en", ttfbMs: 412, renderedAt: RENDERED_AT, sinceNavMs: 1800 };

function entry(overrides: Partial<NavigationEntryLike> = {}): NavigationEntryLike {
  return {
    name: "https://aipowerranking.com/en?utm_source=x#top",
    type: "navigate",
    startTime: 0,
    responseStart: 412.6,
    activationStart: 0,
    deliveryType: "",
    ...overrides,
  };
}

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";

describe("#499 parseBeaconPayload", () => {
  it("accepts a well-formed body with and without the render timing pair", () => {
    expect(parseBeaconPayload(JSON.stringify(GOOD))).toEqual({ ok: true, payload: GOOD });
    expect(parseBeaconPayload(JSON.stringify({ route: "/en/rankings", ttfbMs: 0 }))).toEqual({
      ok: true,
      payload: { route: "/en/rankings", ttfbMs: 0 },
    });
    expect(parseBeaconPayload(JSON.stringify({ route: "/en", ttfbMs: 60_000 })).ok).toBe(true);
  });

  it.each([
    ["not JSON", "{route:", "invalid_json"],
    ["a JSON array", "[]", "invalid_json"],
    ["JSON null", "null", "invalid_json"],
    ["missing route", JSON.stringify({ ttfbMs: 1 }), "invalid_field"],
    ["missing ttfbMs", JSON.stringify({ route: "/en" }), "invalid_field"],
    ["route not a string", JSON.stringify({ route: 7, ttfbMs: 1 }), "invalid_field"],
    ["route without a leading slash", JSON.stringify({ route: "en", ttfbMs: 1 }), "invalid_field"],
    ["route with a query string", JSON.stringify({ route: "/en?email=a@b.c", ttfbMs: 1 }), "invalid_field"],
    ["route with a fragment", JSON.stringify({ route: "/en#x", ttfbMs: 1 }), "invalid_field"],
    ["route with a space", JSON.stringify({ route: "/en x", ttfbMs: 1 }), "invalid_field"],
    [
      "route over the length cap",
      JSON.stringify({ route: `/${"a".repeat(MAX_ROUTE_LENGTH)}`, ttfbMs: 1 }),
      "invalid_field",
    ],
    ["ttfbMs as a string", JSON.stringify({ route: "/en", ttfbMs: "412" }), "invalid_field"],
    ["ttfbMs negative", JSON.stringify({ route: "/en", ttfbMs: -1 }), "invalid_field"],
    ["ttfbMs over 60000", JSON.stringify({ route: "/en", ttfbMs: 60_001 }), "invalid_field"],
    ["ttfbMs fractional", JSON.stringify({ route: "/en", ttfbMs: 1.5 }), "invalid_field"],
    [
      "renderedAt without sinceNavMs",
      JSON.stringify({ route: "/en", ttfbMs: 1, renderedAt: RENDERED_AT }),
      "invalid_field",
    ],
    ["sinceNavMs without renderedAt", JSON.stringify({ route: "/en", ttfbMs: 1, sinceNavMs: 5 }), "invalid_field"],
    ["renderedAt out of range", JSON.stringify({ ...GOOD, renderedAt: 5 }), "invalid_field"],
    ["sinceNavMs negative", JSON.stringify({ ...GOOD, sinceNavMs: -1 }), "invalid_field"],
    ["an unknown field", JSON.stringify({ ...GOOD, userId: "u_1" }), "unknown_field"],
    ["a smuggled ip field", JSON.stringify({ route: "/en", ttfbMs: 1, ip: "203.0.113.9" }), "unknown_field"],
    ["a body over the byte cap", JSON.stringify({ ...GOOD, pad: "x".repeat(MAX_BODY_BYTES) }), "too_large"],
  ])("rejects %s", (_label, body, error) => {
    expect(parseBeaconPayload(body)).toEqual({ ok: false, error });
  });
});

describe("#499 buildBeaconPayload", () => {
  const base = { userAgent: BROWSER_UA, webdriver: false, prerendering: false, renderedAt: RENDERED_AT, nowMs: 1800.4 };

  it("sends the path without query or fragment, TTFB = responseStart - startTime, and the render timing pair", () => {
    const payload = buildBeaconPayload({ ...base, navigationEntry: entry() });
    expect(payload).toEqual({ route: "/en", ttfbMs: 413, renderedAt: RENDERED_AT, sinceNavMs: 1800 });
    // What the browser builds, the endpoint accepts.
    expect(parseBeaconPayload(JSON.stringify(payload)).ok).toBe(true);
  });

  it("keeps a reload, and omits the render timing pair when the page carried no render time", () => {
    const payload = buildBeaconPayload({ ...base, renderedAt: undefined, navigationEntry: entry({ type: "reload" }) });
    expect(payload).toEqual({ route: "/en", ttfbMs: 413 });
  });

  it.each([
    ["no navigation entry", { navigationEntry: undefined }],
    ["navigator.webdriver", { webdriver: true, navigationEntry: entry() }],
    ["document.prerendering", { prerendering: true, navigationEntry: entry() }],
    ["a prerendered page activated later", { navigationEntry: entry({ activationStart: 120 }) }],
    ["a prerender navigation type", { navigationEntry: entry({ type: "prerender" }) }],
    ["a back/forward navigation", { navigationEntry: entry({ type: "back_forward" }) }],
    ["a document from the browser cache", { navigationEntry: entry({ deliveryType: "cache" }) }],
    ["a bot user agent", { userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1)", navigationEntry: entry() }],
    ["a headless browser", { userAgent: "Mozilla/5.0 HeadlessChrome/131.0", navigationEntry: entry() }],
    ["a TTFB over 60 s", { navigationEntry: entry({ responseStart: 60_001 }) }],
    ["a zero responseStart (not yet received)", { navigationEntry: entry({ responseStart: 0 }) }],
    ["a route over the length cap", { navigationEntry: entry({ name: `https://x.test/${"a".repeat(MAX_ROUTE_LENGTH)}` }) }],
  ])("returns null for %s", (_label, overrides) => {
    expect(buildBeaconPayload({ ...base, ...overrides })).toBeNull();
  });
});

/** A stand-in for `window`; `fire` runs listeners like a browser event. */
function fakeWindow(opts: { readyState?: string; webdriver?: boolean; navEntry?: NavigationEntryLike } = {}) {
  const listeners = new Map<string, Array<() => void>>();
  const sendBeacon = vi.fn<(url: string, data: string) => boolean>(() => true);
  const timers: Array<() => void> = [];
  const win: BeaconWindow = {
    document: { readyState: opts.readyState ?? "loading", prerendering: false },
    navigator: { userAgent: BROWSER_UA, webdriver: opts.webdriver ?? false, sendBeacon },
    performance: {
      getEntriesByType: (type: string) => (type === "navigation" ? [opts.navEntry ?? entry()] : []),
      now: () => 1800,
    },
    addEventListener: (type: string, fn: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener: (type: string, fn: () => void) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((f) => f !== fn)
      );
    },
    setTimeout: (fn: () => void) => {
      timers.push(fn);
      return timers.length;
    },
  };
  const fire = (type: string) => {
    for (const fn of listeners.get(type) ?? []) fn();
  };
  const flushTimers = () => {
    while (timers.length) timers.shift()?.();
  };
  return { win, sendBeacon, fire, flushTimers };
}

describe("#499 installFieldTtfbBeacon", () => {
  it("sends nothing before load, then one beacon to the endpoint after load", () => {
    const { win, sendBeacon, fire, flushTimers } = fakeWindow();
    installFieldTtfbBeacon(win, RENDERED_AT);
    flushTimers();
    expect(sendBeacon).not.toHaveBeenCalled();

    fire("load");
    flushTimers();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const [url, body] = sendBeacon.mock.calls[0] as [string, string];
    expect(url).toBe(FIELD_TTFB_ENDPOINT);
    expect(JSON.parse(body)).toEqual({ route: "/en", ttfbMs: 413, renderedAt: RENDERED_AT, sinceNavMs: 1800 });

    fire("pagehide");
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });

  it("sends on pagehide when the page leaves before load, and only once", () => {
    const { win, sendBeacon, fire, flushTimers } = fakeWindow();
    installFieldTtfbBeacon(win, RENDERED_AT);
    fire("pagehide");
    fire("load");
    flushTimers();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });

  it("schedules the send when the document has already loaded", () => {
    const { win, sendBeacon, flushTimers } = fakeWindow({ readyState: "complete" });
    installFieldTtfbBeacon(win, RENDERED_AT);
    expect(sendBeacon).not.toHaveBeenCalled();
    flushTimers();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });

  it("never sends from a webdriver-controlled browser or for a prerender navigation", () => {
    for (const opts of [{ webdriver: true }, { navEntry: entry({ type: "prerender" }) }]) {
      const { win, sendBeacon, fire, flushTimers } = fakeWindow(opts);
      installFieldTtfbBeacon(win, RENDERED_AT);
      fire("load");
      flushTimers();
      fire("pagehide");
      expect(sendBeacon).not.toHaveBeenCalled();
    }
  });

  it("never throws when sendBeacon throws, and still sends only once", () => {
    const { win, sendBeacon, fire, flushTimers } = fakeWindow();
    sendBeacon.mockImplementation(() => {
      throw new TypeError("beacon refused");
    });
    installFieldTtfbBeacon(win, RENDERED_AT);
    fire("load");
    expect(() => flushTimers()).not.toThrow();
    expect(() => fire("pagehide")).not.toThrow();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });

  it("the returned cleanup removes the listeners", () => {
    const { win, sendBeacon, fire, flushTimers } = fakeWindow();
    const cleanup = installFieldTtfbBeacon(win, RENDERED_AT);
    cleanup();
    fire("load");
    fire("pagehide");
    flushTimers();
    expect(sendBeacon).not.toHaveBeenCalled();
  });

  // A language switch remounts the [lang] root layout inside the same document.
  it("sends nothing more when the component remounts after the send", () => {
    const { win, sendBeacon, fire, flushTimers } = fakeWindow();
    const cleanup = installFieldTtfbBeacon(win, RENDERED_AT);
    fire("load");
    flushTimers();
    expect(sendBeacon).toHaveBeenCalledTimes(1);

    cleanup();
    win.document.readyState = "complete";
    for (let i = 1; i <= 2; i += 1) {
      const unmount = installFieldTtfbBeacon(win, RENDERED_AT + i);
      flushTimers();
      fire("pagehide");
      unmount();
    }
    expect(sendBeacon).toHaveBeenCalledTimes(1);
  });

  it.each(["loading", "complete"])(
    "sends exactly once, with the document's own render time, when it remounts before the send (%s)",
    (readyState) => {
      const { win, sendBeacon, fire, flushTimers } = fakeWindow({ readyState });
      installFieldTtfbBeacon(win, RENDERED_AT)();
      installFieldTtfbBeacon(win, RENDERED_AT + 60_000);
      fire("load");
      flushTimers();
      fire("pagehide");
      expect(sendBeacon).toHaveBeenCalledTimes(1);
      expect(JSON.parse(sendBeacon.mock.calls[0]?.[1] ?? "{}").renderedAt).toBe(RENDERED_AT);
    }
  );

  it("sends one beacon for each new document", () => {
    for (let i = 0; i < 2; i += 1) {
      const { win, sendBeacon, fire, flushTimers } = fakeWindow();
      installFieldTtfbBeacon(win, RENDERED_AT);
      fire("load");
      flushTimers();
      expect(sendBeacon).toHaveBeenCalledTimes(1);
    }
  });
});
