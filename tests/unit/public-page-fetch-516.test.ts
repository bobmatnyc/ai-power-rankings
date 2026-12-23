import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Why: #516 — the page-date probe contacts search-result URLs nobody has vetted. It read a
 * 60 MB body in full and followed a redirect to a private address.
 * What: The probe stops reading at the byte cap, contacts only hosts whose every address is
 * public, checks each redirect hop, and reports a refusal as "unavailable", which the gate
 * keeps and counts. Driven through `ContentExtractor.probePageDate` with a fake DNS and a
 * fake `fetch`; no network.
 * Test: `npx vitest run tests/unit/public-page-fetch-516.test.ts`.
 */

const dns = vi.hoisted(() => ({
  hosts: {} as Record<string, string[]>,
  hang: false,
  // #575: answers given in turn, one per lookup, before `hosts` applies (DNS rebinding).
  answers: {} as Record<string, string[][]>,
  lookups: [] as string[],
}));

vi.mock("node:dns/promises", () => ({
  lookup: (host: string) => {
    dns.lookups.push(host);
    if (dns.hang) return new Promise(() => undefined);
    const addresses = dns.answers[host]?.shift() ?? dns.hosts[host];
    if (!addresses) return Promise.reject(new Error("ENOTFOUND"));
    return Promise.resolve(addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
  },
}));

// #575: records which addresses each hop connected to; the request itself goes to the `fetch` stub.
const pinned = vi.hoisted(() => ({ calls: [] as Array<{ url: string; addresses: readonly string[] }> }));
vi.mock("../../lib/services/pinned-page-request", () => ({
  requestPinned: (url: URL, addresses: readonly string[], init: { headers: Record<string, string>; signal: AbortSignal }) => {
    pinned.calls.push({ url: url.href, addresses: [...addresses] });
    return globalThis.fetch(url.href, { headers: init.headers, signal: init.signal, redirect: "manual" });
  },
}));

import { ArticleIngestionService, ContentExtractor } from "../../lib/services/article-ingestion.service";
import { gateStalePages } from "../../lib/services/page-date-gate";
import { PAGE_DATE_UNAVAILABLE } from "../../lib/services/page-published-date";
import {
  fetchPublicHtml,
  INSERT_PAGE_FETCH_MAX_BYTES,
  isPublicAddress,
  PAGE_FETCH_MAX_BYTES,
} from "../../lib/services/public-page-fetch";

const START = "https://news.example/post";
const PAGE = '<html><head><meta property="article:published_time" content="2025-01-10T00:00:00Z"></head></html>';
const PAGE_SIGNAL = { value: "2025-01-10T00:00:00.000Z", strength: "structured" };

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

/**
 * A fake site: `routes[url]` answers that URL. Like the real `fetch`, it follows a redirect
 * itself unless the caller asks for `redirect: "manual"`. Returns the URLs contacted.
 */
function stubSite(routes: Record<string, () => Response>): string[] {
  const contacted: string[] = [];
  const answer = (url: string, init?: RequestInit): Response => {
    contacted.push(url);
    const response = (routes[url] ?? (() => new Response(PAGE)))();
    const location = response.headers.get("location");
    return location && init?.redirect !== "manual" ? answer(new URL(location, url).href, init) : response;
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => answer(String(input), init));
  return contacted;
}

beforeEach(() => {
  dns.hosts = { "news.example": ["93.184.215.14"], "cdn.example": ["2606:4700::1111"] };
  dns.hang = false;
  dns.answers = {};
  dns.lookups = [];
  pinned.calls = [];
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("byte cap", () => {
  it("stops reading an oversized body at the cap, refuses the probe, and the gate keeps and counts it", async () => {
    const chunk = new Uint8Array(256 * 1024).fill(32);
    const totalChunks = 240; // 60 MB
    let sent = 0;
    let cancelled = false;
    const oversized = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === totalChunks) return controller.close();
            controller.enqueue(sent === 0 ? new TextEncoder().encode(PAGE) : chunk);
            sent++;
          },
          cancel() {
            cancelled = true;
          },
        })
      );
    stubSite({ [START]: oversized });
    const extractor = new ContentExtractor();

    const out = await gateStalePages([{ url: START }], {
      cap: 5,
      windowDays: 14,
      nowMs: Date.UTC(2026, 11, 19),
      probe: (url) => extractor.probePageDate(url),
    });

    expect(out).toMatchObject({ kept: [{ url: START }], stale: [], unreadable: 1 });
    expect(cancelled).toBe(true);
    expect(sent * chunk.byteLength).toBeLessThan(PAGE_FETCH_MAX_BYTES + 4 * chunk.byteLength);
  });

  it("reads a page just under the cap", async () => {
    stubSite({ [START]: () => new Response(PAGE + " ".repeat(PAGE_FETCH_MAX_BYTES - PAGE.length)) });
    await expect(new ContentExtractor().probePageDate(START)).resolves.toEqual(PAGE_SIGNAL);
  });
});

describe("public hosts only", () => {
  it.each([
    ["127.0.0.1", "http://127.0.0.1/admin"],
    ["the IPv6 loopback", "http://[::1]/admin"],
    ["a hostname that resolves to a private address", "https://internal.example/x"],
  ])("does not follow a redirect to %s", async (_label, location) => {
    dns.hosts["internal.example"] = ["10.0.0.8"];
    const contacted = stubSite({ [START]: () => redirect(location) });

    await expect(new ContentExtractor().probePageDate(START)).resolves.toBe(PAGE_DATE_UNAVAILABLE);

    expect(contacted).toEqual([START]);
  });

  it("checks every hop, not only the first redirect", async () => {
    const second = "https://cdn.example/a";
    const contacted = stubSite({
      [START]: () => redirect(second),
      [second]: () => redirect("http://169.254.169.254/latest/meta-data"),
    });

    await expect(new ContentExtractor().probePageDate(START)).resolves.toBe(PAGE_DATE_UNAVAILABLE);

    expect(contacted).toEqual([START, second]);
  });

  it.each([
    ["private IPv4", ["192.168.1.4"]],
    ["loopback IPv4", ["127.0.0.1"]],
    ["link-local IPv4", ["169.254.169.254"]],
    ["loopback IPv6", ["::1"]],
    ["unique-local IPv6", ["fd00::1"]],
    ["link-local IPv6", ["fe80::1"]],
    ["IPv4-mapped loopback", ["::ffff:127.0.0.1"]],
    ["one public and one private address", ["93.184.215.14", "10.0.0.1"]],
  ])("does not contact a host that resolves to %s", async (_label, addresses) => {
    dns.hosts["trap.example"] = addresses;
    const contacted = stubSite({});

    await expect(new ContentExtractor().probePageDate("https://trap.example/x")).resolves.toBe(PAGE_DATE_UNAVAILABLE);

    expect(contacted).toEqual([]);
  });

  it.each(["http://127.0.0.1/", "http://2130706433/", "http://[::ffff:10.0.0.1]/", "http://10.1.2.3:8080/"])(
    "does not contact the literal address %s",
    async (url) => {
      const contacted = stubSite({});
      await expect(new ContentExtractor().probePageDate(url)).resolves.toBe(PAGE_DATE_UNAVAILABLE);
      expect(contacted).toEqual([]);
    }
  );

  it("still follows a redirect between public hosts, relative ones included, and reads the date", async () => {
    const contacted = stubSite({
      [START]: () => redirect("/moved"),
      "https://news.example/moved": () => redirect("https://cdn.example/final"),
    });

    await expect(new ContentExtractor().probePageDate(START)).resolves.toEqual(PAGE_SIGNAL);

    expect(contacted).toEqual([START, "https://news.example/moved", "https://cdn.example/final"]);
  });

  it("gives up on a redirect loop", async () => {
    const contacted = stubSite({ [START]: () => redirect(START) });
    await expect(fetchPublicHtml(START, { headers: {}, timeoutMs: 1000 })).rejects.toThrow("redirects");
    expect(contacted).toHaveLength(6);
  });

  it("applies the time limit to a DNS lookup that never answers", async () => {
    dns.hang = true;
    stubSite({});
    await expect(fetchPublicHtml(START, { headers: {}, timeoutMs: 20 })).rejects.toThrow(/timeout/i);
  });
});

describe("DNS rebinding (#575)", () => {
  it("connects each hop to the address it checked; a DNS answer that flips to private is never used", async () => {
    const flip = "https://flip.example/post";
    dns.answers["flip.example"] = [["93.184.215.14"], ["127.0.0.1"]];
    stubSite({ [flip]: () => new Response(PAGE) });

    await expect(fetchPublicHtml(flip, { headers: {}, timeoutMs: 1000 })).resolves.toBe(PAGE);

    expect(dns.lookups).toEqual(["flip.example"]);
    expect(pinned.calls).toEqual([{ url: flip, addresses: ["93.184.215.14"] }]);
  });

  it("refuses the next hop when the same host's answer has flipped to private", async () => {
    const flip = "https://flip.example/post";
    dns.answers["flip.example"] = [["93.184.215.14"], ["127.0.0.1"]];
    const contacted = stubSite({ [flip]: () => redirect("/again") });

    await expect(new ContentExtractor().probePageDate(flip)).resolves.toBe(PAGE_DATE_UNAVAILABLE);

    expect(contacted).toEqual([flip]);
    expect(pinned.calls).toEqual([{ url: flip, addresses: ["93.184.215.14"] }]);
  });
});

describe("isPublicAddress", () => {
  it.each(["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"])("public: %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
  it.each(["0.0.0.0", "172.31.255.255", "100.64.0.1", "224.0.0.1", "255.255.255.255", "::", "2002:7f00:1::", "64:ff9b::a00:1", "host"])(
    "not public: %s",
    (address) => {
      expect(isPublicAddress(address)).toBe(false);
    }
  );
});

describe("the insert path's own fetch (#575)", () => {
  const body =
    "<html><body><article>" +
    "<p>The vendor shipped a coding agent release with review and a terminal mode.</p>".repeat(5) +
    "</article></body></html>";

  it("reads a public page over the probe's cap and under its own on a manual ingest", async () => {
    const page = "https://news.example/insert-path"; // its own URL: a probed page is cached process-wide
    stubSite({ [page]: () => new Response(body + " ".repeat(PAGE_FETCH_MAX_BYTES)) });
    const extractor = new ContentExtractor();

    await expect(extractor.probePageDate(page)).resolves.toBe(PAGE_DATE_UNAVAILABLE);
    const extracted = await extractor.extractFromUrl(page, { maxBytes: INSERT_PAGE_FETCH_MAX_BYTES });

    expect(extracted.content).toContain("coding agent release");
  });

  // #575 review: the cron insert shares this path, so its default stays the probe's 2 MB.
  it("refuses a body over 2 MB by default, the cap every automated insert uses", async () => {
    const page = "https://news.example/insert-cron-default";
    stubSite({ [page]: () => new Response(body + " ".repeat(PAGE_FETCH_MAX_BYTES)) });

    await expect(new ContentExtractor().extractFromUrl(page)).rejects.toThrow(`body over ${PAGE_FETCH_MAX_BYTES} bytes`);
  });

  it.each([
    ["an automated candidate", { isAutoIngested: true, discoveredVia: "window" as const }, PAGE_FETCH_MAX_BYTES],
    ["a manual ingest", undefined, INSERT_PAGE_FETCH_MAX_BYTES],
  ])("ingestArticle gives %s its cap", async (_label, metadata, cap) => {
    const service = new ArticleIngestionService();
    const extractor = new ContentExtractor();
    const extractFromUrl = vi.spyOn(extractor, "extractFromUrl").mockRejectedValue(new Error("stop after extract"));
    Object.defineProperty(service, "_contentExtractor", { value: extractor });

    await expect(
      service.ingestArticle({ type: "url", input: "https://news.example/cap", dryRun: true, metadata })
    ).rejects.toThrow("stop after extract");
    expect(extractFromUrl).toHaveBeenCalledWith("https://news.example/cap", { maxBytes: cap });
  });

  it("refuses a body over its cap and stops reading it", async () => {
    const page = "https://news.example/insert-oversized";
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    stubSite({
      [page]: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent === 60) return controller.close();
              controller.enqueue(sent === 0 ? new TextEncoder().encode(body) : chunk);
              sent++;
            },
          })
        ),
    });

    await expect(new ContentExtractor().extractFromUrl(page, { maxBytes: INSERT_PAGE_FETCH_MAX_BYTES })).rejects.toThrow(
      `body over ${INSERT_PAGE_FETCH_MAX_BYTES} bytes`
    );
    expect(sent * chunk.byteLength).toBeLessThan(INSERT_PAGE_FETCH_MAX_BYTES + 4 * chunk.byteLength);
  });

  it.each([
    ["a host that resolves to a private address", "https://internal.example/insert", [] as string[]],
    ["a redirect to a private address", "https://news.example/insert-redirect", ["https://news.example/insert-redirect"]],
  ])("refuses %s and contacts nothing private", async (_label, page, expectedContacts) => {
    dns.hosts["internal.example"] = ["10.0.0.8"];
    const contacted = stubSite({
      "https://news.example/insert-redirect": () => redirect("http://127.0.0.1/admin"),
      "https://internal.example/insert": () => new Response(body),
    });

    await expect(new ContentExtractor().extractFromUrl(page)).rejects.toThrow("Page fetch refused");
    expect(contacted).toEqual(expectedContacts);
  });

  // Error arm: a host-check failure must not let the page through.
  it("throws when the host check itself fails (DNS error)", async () => {
    const contacted = stubSite({});
    await expect(new ContentExtractor().extractFromUrl("https://unknown.example/insert")).rejects.toThrow("ENOTFOUND");
    expect(contacted).toEqual([]);
  });
});
