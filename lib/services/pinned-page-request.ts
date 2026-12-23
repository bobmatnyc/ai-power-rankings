/**
 * One HTTP(S) request that connects only to addresses already checked (#575).
 *
 * Why: `fetchPublicHtml` checked that a host's addresses were public, then `fetch` resolved the
 * host again when it connected. A DNS answer that changed in between (DNS rebinding) could
 * reach a private address.
 * What: `requestPinned` sends one GET to `url` with Node's own `http`/`https`. The socket's
 * `lookup` returns `addresses` and never asks DNS, so the connection goes to an address the
 * caller checked. The host name still goes out as the `Host` header and the TLS server name,
 * so certificates are verified against it. Redirects are not followed. #586: a URL's userinfo
 * (`user:pass@`) is dropped, never sent as Basic auth. A gzip, deflate or br
 * body is decoded. The answer is a web `Response` whose body the caller reads or cancels.
 * Test: `tests/unit/pinned-page-request-575.test.ts`; `tests/unit/public-page-fetch-516.test.ts`.
 */

import http from "node:http";
import https from "node:https";
import type { LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import zlib from "node:zlib";

/** Statuses a `Response` must carry with no body. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

/** A socket `lookup` that answers with `addresses` only; it never resolves `hostname`. */
function pinnedLookup(addresses: readonly string[]) {
  return (_hostname: string, options: { all?: boolean; family?: number | string }, callback: LookupCallback) => {
    const wanted = options.family === 4 || options.family === "IPv4" ? 4 : options.family === 6 || options.family === "IPv6" ? 6 : 0;
    const entries = addresses
      .map((address) => ({ address, family: isIP(address) }))
      .filter((entry) => entry.family !== 0 && (wanted === 0 || entry.family === wanted));
    if (entries.length === 0) {
      const error: NodeJS.ErrnoException = new Error("no checked address for this family");
      error.code = "ENOTFOUND";
      callback(error, options.all ? [] : "");
      return;
    }
    if (options.all) callback(null, entries);
    else callback(null, entries[0].address, entries[0].family);
  };
}

/** The decoded body stream for `content-encoding`; the raw stream when there is none. */
function decoded(response: http.IncomingMessage): Readable {
  const encoding = String(response.headers["content-encoding"] ?? "").trim().toLowerCase();
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? zlib.createGunzip()
      : encoding === "deflate"
        ? zlib.createInflate()
        : encoding === "br"
          ? zlib.createBrotliDecompress()
          : null;
  if (decoder === null) return response;
  response.on("error", (error) => decoder.destroy(error));
  decoder.on("close", () => response.destroy());
  return response.pipe(decoder);
}

function toHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  return headers;
}

/** See this file's header. Rejects on a network error or when `init.signal` aborts. */
export function requestPinned(
  url: URL,
  addresses: readonly string[],
  init: { headers: Record<string, string>; signal: AbortSignal }
): Promise<Response> {
  const client = url.protocol === "https:" ? https : http;
  const headers = { "accept-encoding": "gzip, deflate, br", ...init.headers };
  // #586: Node sends `user:pass@` as `Authorization: Basic`; a redirect target must not choose that.
  const target = new URL(url.href);
  target.username = "";
  target.password = "";
  return new Promise<Response>((resolve, reject) => {
    const request = client.request(
      target,
      { method: "GET", headers, signal: init.signal, lookup: pinnedLookup(addresses), agent: false },
      (response) => {
        const status = response.statusCode ?? 0;
        if (NULL_BODY_STATUSES.has(status)) response.resume();
        const body = NULL_BODY_STATUSES.has(status) ? null : (Readable.toWeb(decoded(response)) as ReadableStream<Uint8Array>);
        try {
          resolve(new Response(body, { status, statusText: response.statusMessage ?? "", headers: toHeaders(response.headers) }));
        } catch (error) {
          response.destroy();
          reject(error);
        }
      }
    );
    request.on("error", reject);
    request.end();
  });
}
