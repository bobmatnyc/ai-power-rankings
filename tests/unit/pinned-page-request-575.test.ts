import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";

/**
 * Why: #575 — the page-date probe checked a host's addresses, then `fetch` resolved the host
 * again to connect, so a DNS answer that flipped in between (DNS rebinding) reached it.
 * What: Drives the real `requestPinned` against a server on 127.0.0.1 under a host name no
 * DNS knows (`.example` is reserved), so the request reaches the server only through the
 * pinned address; the `node:dns/promises` lookup the checker uses is counted and stays at 0. Also: gzip decoding, a redirect
 * returned unfollowed, an aborted request rejects. Loopback only; no outside network.
 * Test: `npx vitest run tests/unit/pinned-page-request-575.test.ts`.
 */

vi.unmock("../../lib/services/pinned-page-request");

const dnsCalls = vi.hoisted(() => ({ promises: 0 }));
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => {
    dnsCalls.promises++;
    throw new Error("DNS must not be asked");
  },
}));
import { requestPinned } from "../../lib/services/pinned-page-request";

let port = 0;
const seen: Array<{ host: string | undefined; path: string | undefined }> = [];
const server = http.createServer((req, res) => {
  seen.push({ host: req.headers.host, path: req.url });
  if (req.url === "/gzip") {
    res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/html" });
    res.end(zlib.gzipSync("<html>decoded page</html>"));
  } else if (req.url === "/redirect") {
    res.writeHead(302, { location: "http://10.0.0.8/internal" });
    res.end();
  } else if (req.url === "/hang") {
    res.writeHead(200);
    res.write("partial");
  } else {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>pinned page</html>");
  }
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  seen.length = 0;
  dnsCalls.promises = 0;
});

const signal = () => AbortSignal.timeout(5_000);

describe("requestPinned (#575)", () => {
  it("connects to the checked address under the page's host name and never asks DNS", async () => {
    const url = new URL(`http://rebind.example:${port}/post`);

    const response = await requestPinned(url, ["127.0.0.1"], { headers: { "User-Agent": "t" }, signal: signal() });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("<html>pinned page</html>");
    expect(seen).toEqual([{ host: `rebind.example:${port}`, path: "/post" }]);
    expect(dnsCalls.promises).toBe(0);
  });

  it("fails, and contacts nothing, when no checked address fits", async () => {
    const url = new URL(`http://rebind.example:${port}/post`);
    await expect(requestPinned(url, [], { headers: {}, signal: signal() })).rejects.toThrow();
    expect(seen).toEqual([]);
    expect(dnsCalls.promises).toBe(0);
  });

  it("decodes a gzip body", async () => {
    const response = await requestPinned(new URL(`http://rebind.example:${port}/gzip`), ["127.0.0.1"], {
      headers: {},
      signal: signal(),
    });
    await expect(response.text()).resolves.toBe("<html>decoded page</html>");
  });

  it("returns a redirect without following it", async () => {
    const response = await requestPinned(new URL(`http://rebind.example:${port}/redirect`), ["127.0.0.1"], {
      headers: {},
      signal: signal(),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("http://10.0.0.8/internal");
    expect(seen).toHaveLength(1);
  });

  it("rejects a body read when the signal aborts", async () => {
    const controller = new AbortController();
    const response = await requestPinned(new URL(`http://rebind.example:${port}/hang`), ["127.0.0.1"], {
      headers: {},
      signal: controller.signal,
    });
    const read = response.text();
    controller.abort(new Error("timeout"));
    await expect(read).rejects.toThrow();
  });
});
