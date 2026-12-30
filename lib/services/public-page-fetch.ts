/**
 * Bounded HTML fetch of an unvetted search-result URL, public hosts only (#516).
 *
 * Why: the page-date probe fetches up to four search-result pages at once, before any filter
 * has read them. A plain `fetch` read a 60 MB body in full and followed a redirect to a
 * private address.
 * What: `fetchPublicHtml` checks every hop's host before it contacts it: each address the
 * host resolves to must be public (IPv4 and IPv6), or the fetch is refused. It follows
 * redirects itself, at most MAX_REDIRECTS, and cancels the body once it passes
 * PAGE_FETCH_MAX_BYTES (decompressed), or the caller's `maxBytes` (#575). One time limit covers
 * DNS, every hop and the body.
 * It throws on any refusal, network error or non-2xx status.
 * #575: each hop connects only to the addresses this check accepted (`requestPinned`); the
 * host is not resolved again at connect time, so a DNS answer that changes between the check
 * and the connection (DNS rebinding) cannot reach a private address.
 * Test: `tests/unit/public-page-fetch-516.test.ts`, `tests/unit/pinned-page-request-575.test.ts`.
 */

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { requestPinned } from "./pinned-page-request"; // #575

export const PAGE_FETCH_MAX_BYTES = 2 * 1024 * 1024;
/**
 * #575: the cap for a MANUAL (admin) URL ingest only. Every automated (cron) fetch, probe and
 * insert alike, uses PAGE_FETCH_MAX_BYTES. Larger so an admin can ingest a page over 2 MB; it
 * still stops a 60 MB body. Whether admin ingests need more than 2 MB is the owner's decision.
 */
export const INSERT_PAGE_FETCH_MAX_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The fetch was stopped by this module's own rules, not by the network or the site. */
export class PageFetchRefusedError extends Error {
  constructor(reason: string) {
    super(`Page fetch refused: ${reason}`);
    this.name = "PageFetchRefusedError";
  }
}

/** IANA special-purpose ranges: private, loopback, link-local, shared, documentation, multicast, reserved. */
const NON_PUBLIC = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NON_PUBLIC.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["2001::", 23], // Teredo and other protocol assignments
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4 embeds an IPv4 address
  ["3fff::", 20],
] as const) {
  NON_PUBLIC.addSubnet(net, prefix, "ipv6");
}
/** Only 2000::/3 is global unicast, so ::1, fc00::/7, fe80::/10 and IPv4-mapped addresses are refused. */
const GLOBAL_UNICAST_V6 = new BlockList();
GLOBAL_UNICAST_V6.addSubnet("2000::", 3, "ipv6");

/** True when `address` is a public IP address; false for a special-purpose one or a value that is not an IP. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NON_PUBLIC.check(address, "ipv4");
  if (family === 6) return GLOBAL_UNICAST_V6.check(address, "ipv6") && !NON_PUBLIC.check(address, "ipv6");
  return false;
}

/** Rejects when `signal` aborts; `dns.lookup` takes no signal of its own. */
function abortOf(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/**
 * Throws unless `url` is http(s) and every address of its host is public.
 * #575: returns the checked addresses; the hop connects to these and nothing else.
 */
async function checkedAddresses(url: URL, signal: AbortSignal): Promise<string[]> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PageFetchRefusedError(`protocol ${url.protocol}`);
  }
  // `URL` has already normalised forms such as 0x7f.1 and 2130706433 to dotted IPv4.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [host]
    : (await Promise.race([lookup(host, { all: true }), abortOf(signal)])).map((entry) => entry.address);
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new PageFetchRefusedError("host is not public");
  }
  return addresses;
}

/** Reads at most `maxBytes` of the body; cancels it and throws when there is more. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let html = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return html + decoder.decode();
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PageFetchRefusedError(`body over ${maxBytes} bytes`);
    }
    html += decoder.decode(value, { stream: true });
  }
}

/** See this file's header. */
export async function fetchPublicHtml(
  url: string,
  options: { headers: Record<string, string>; timeoutMs: number; maxBytes?: number }
): Promise<string> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let target = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const addresses = await checkedAddresses(target, signal);
    // #575: connect to the checked addresses; `fetch` would resolve the host a second time.
    const response = await requestPinned(target, addresses, { headers: options.headers, signal });
    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
    if (location === null) {
      if (response.ok) return readCapped(response, options.maxBytes ?? PAGE_FETCH_MAX_BYTES); // #575
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Failed to fetch URL: ${response.status} ${response.statusText}`);
    }
    await response.body?.cancel().catch(() => undefined);
    target = new URL(location, target);
  }
  throw new PageFetchRefusedError(`more than ${MAX_REDIRECTS} redirects`);
}
