import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import zlib from "node:zlib";

/**
 * Why: #575 — the page-date probe checked a host's addresses, then `fetch` resolved the host
 * again to connect, so a DNS answer that flipped in between (DNS rebinding) reached it.
 * What: Drives the real `requestPinned` against a server on 127.0.0.1 under a host name no
 * DNS knows (`.example` is reserved), so the request reaches the server only through the
 * pinned address; the `node:dns/promises` lookup the checker uses is counted and stays at 0. Also: gzip decoding, a redirect
 * returned unfollowed, an aborted request rejects. #586: over https, the TLS server name is
 * the page's host name and the certificate is checked against it (a self-signed loopback
 * server, its certificate made by `openssl` and passed as `ca`). Loopback only; no outside network.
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
const authorizations: Array<string | undefined> = []; // #586
const server = http.createServer((req, res) => {
  seen.push({ host: req.headers.host, path: req.url });
  authorizations.push(req.headers.authorization);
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
  authorizations.length = 0;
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

  // #586: Node turns a URL's `user:pass@` into a Basic `Authorization` header. A redirect
  // target chosen by the page must not make the pipeline send credentials anywhere.
  it("never sends a URL's userinfo as Basic auth", async () => {
    const url = new URL(`http://press:s3cret@rebind.example:${port}/post`);

    const response = await requestPinned(url, ["127.0.0.1"], { headers: {}, signal: signal() });

    expect(response.status).toBe(200);
    expect(authorizations).toEqual([undefined]);
    expect(seen).toEqual([{ host: `rebind.example:${port}`, path: "/post" }]);
    expect(url.username).toBe("press"); // the caller's URL is not changed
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

/** #586: a self-signed certificate for `hostName`, made with the `openssl` binary in `dir`. */
function selfSignedCertificate(dir: string, hostName: string): { key: Buffer; cert: Buffer } {
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "2",
      "-subj", `/CN=${hostName}`, "-addext", `subjectAltName=DNS:${hostName}`],
    { stdio: "ignore" }
  );
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

describe("requestPinned over https (#586)", () => {
  let tlsPort = 0;
  let certDir = "";
  let cert: Buffer;
  const serverNames: Array<string | false> = [];
  let tlsServer: https.Server;

  beforeAll(async () => {
    certDir = mkdtempSync(path.join(tmpdir(), "pinned-586-"));
    const pair = selfSignedCertificate(certDir, "rebind.example");
    cert = pair.cert;
    tlsServer = https.createServer(pair, (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>tls page</html>");
    });
    tlsServer.on("secureConnection", (socket: TLSSocket) => serverNames.push(socket.servername));
    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
    tlsPort = (tlsServer.address() as AddressInfo).port;
  });
  afterAll(async () => {
    tlsServer.closeAllConnections();
    await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    rmSync(certDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    serverNames.length = 0;
    // Trust the test certificate only; every other option is requestPinned's own.
    const original = https.request.bind(https) as (...args: unknown[]) => http.ClientRequest;
    vi.spyOn(https, "request").mockImplementation(((url: URL, options: https.RequestOptions, callback: () => void) =>
      original(url, { ...options, ca: cert }, callback)) as unknown as typeof https.request);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends the page's host name as the TLS server name and verifies the certificate against it", async () => {
    const url = new URL(`https://rebind.example:${tlsPort}/post`);

    const response = await requestPinned(url, ["127.0.0.1"], { headers: {}, signal: signal() });

    await expect(response.text()).resolves.toBe("<html>tls page</html>");
    expect(serverNames).toEqual(["rebind.example"]);
    expect(dnsCalls.promises).toBe(0);
    const options = vi.mocked(https.request).mock.calls[0][1] as https.RequestOptions;
    expect(options).toMatchObject({ agent: false });
    expect(options.rejectUnauthorized).not.toBe(false);
  });

  it("refuses a certificate that does not name the page's host", async () => {
    const url = new URL(`https://other.example:${tlsPort}/post`);

    await expect(requestPinned(url, ["127.0.0.1"], { headers: {}, signal: signal() })).rejects.toMatchObject({
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    expect(dnsCalls.promises).toBe(0);
  });
});
