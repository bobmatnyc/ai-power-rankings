/**
 * Why: #575 — page fetches (the page-date probe, the feeds, the insert path) now connect through
 * `requestPinned` and check each host's DNS answer first. Suites that stub `fetch` would
 * otherwise open real sockets and make real DNS queries.
 * What: In every test file, `requestPinned` sends the request through `globalThis.fetch`
 * (`redirect: "manual"`), so a suite's `fetch` stub answers it, and `node:dns/promises`
 * `lookup` answers every name with one public address. A suite that tests either calls
 * `vi.unmock` or its own `vi.mock` on the same module.
 * Test: `tests/unit/pinned-page-request-575.test.ts` unmocks the transport.
 */
import { vi } from "vitest";

vi.mock("../../../lib/services/pinned-page-request", () => ({
  requestPinned: (url: URL, _addresses: readonly string[], init: { headers: Record<string, string>; signal: AbortSignal }) =>
    globalThis.fetch(url.href, { headers: init.headers, signal: init.signal, redirect: "manual" }),
}));

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "93.184.215.14", family: 4 }],
}));
