/**
 * #510: /api/og/tool and /api/og/ranking returned 500 whenever query params were present.
 *
 * Why: Satori rejects a <div> with more than one child node unless it has display:flex, and
 * `{score}/100`, `by {company}` and `{totalTools} Tools Ranked` are two nodes each. The error
 * is thrown while the PNG streams, so a test must read the body, not only the status.
 * What: calls each GET handler with the documented params, the URLs lib/og-utils.ts builds,
 * and hostile params, and asserts a complete PNG body.
 * Test: this file.
 */
import { describe, expect, it } from "vitest";
import type { NextRequest } from "next/server";
import { GET as generalGET } from "../../app/api/og/route";
import { GET as rankingGET } from "../../app/api/og/ranking/route";
import { GET as toolGET } from "../../app/api/og/tool/route";
import { generateRankingOGImageUrl, generateToolOGImageUrl } from "../../lib/og-utils";
import { clipText, parseBoundedInt } from "../../lib/og-params";

const BASE = "http://localhost:3000";
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

type Handler = (request: NextRequest) => Promise<Response>;

async function expectPng(handler: Handler, url: string): Promise<void> {
  const response = await handler(new Request(url) as unknown as NextRequest);
  expect(response.status, url).toBe(200);
  expect(response.headers.get("content-type"), url).toBe("image/png");
  // Rendering happens while the body streams; a Satori error rejects here.
  const bytes = new Uint8Array(await response.arrayBuffer());
  expect(Array.from(bytes.slice(0, 4)), url).toEqual(PNG_MAGIC);
}

describe("#510 OG routes render with query params", () => {
  it.each([
    `${BASE}/api/og/tool?name=Grok%20App&category=AI%20Assistant&rank=1&score=90`,
    `${BASE}/api/og/tool?name=Cursor&category=code-editor&company=Anysphere`,
    generateToolOGImageUrl({ name: "Cursor", category: "code-editor", rank: 2, score: 87.6, company: "Anysphere" }, BASE),
    `${BASE}/api/og/tool`,
  ])("tool: %s", async (url) => {
    await expectPng(toolGET, url);
  }, 30_000);

  it.each([
    `${BASE}/api/og/ranking?title=AI%20Tool%20Rankings&period=December%202026&topTools=Grok%20App,Cursor,Claude%20Code&totalTools=50`,
    generateRankingOGImageUrl(
      { title: "AI Tool Rankings", period: "December 2026", topTools: ["Grok App", "Cursor", "Claude Code"], totalTools: 50 },
      BASE
    ),
    `${BASE}/api/og/ranking`,
  ])("ranking: %s", async (url) => {
    await expectPng(rankingGET, url);
  }, 30_000);

  it("general: still renders with title, subtitle and rank", async () => {
    await expectPng(generalGET, `${BASE}/api/og?title=X&subtitle=Y&rank=1`);
  }, 30_000);
});

describe("#510 OG routes fall back on hostile params", () => {
  const longName = "A".repeat(5000);
  it.each([
    ["non-numeric rank and score", `${BASE}/api/og/tool?rank=abc&score=NaN`],
    ["out-of-range rank and score", `${BASE}/api/og/tool?rank=-3&score=1e9`],
    ["5000-char name and company", `${BASE}/api/og/tool?name=${longName}&company=${longName}`],
    // Not fetched: the route ignores `logo`, so neither a bad nor an internal URL is requested.
    ["relative logo", `${BASE}/api/og/tool?logo=notaurl`],
    ["internal logo URL", `${BASE}/api/og/tool?logo=${encodeURIComponent("http://127.0.0.1:1/x.png")}`],
  ])("tool: %s", async (_label, url) => {
    await expectPng(toolGET, url);
  }, 30_000);

  it.each([
    ["empty topTools", `${BASE}/api/og/ranking?topTools=`],
    ["blank topTools and non-numeric totalTools", `${BASE}/api/og/ranking?topTools=,,,&totalTools=abc`],
    ["5000-char title and tool", `${BASE}/api/og/ranking?title=${longName}&topTools=${longName}`],
  ])("ranking: %s", async (_label, url) => {
    await expectPng(rankingGET, url);
  }, 30_000);
});

describe("#510 og-params sanitisers", () => {
  it("clipText trims, clips and maps empty to undefined", () => {
    expect(clipText("  Cursor  ", 10)).toBe("Cursor");
    expect(clipText("abcdef", 4)).toBe("abc…");
    expect(clipText("   ", 4)).toBeUndefined();
    expect(clipText(null, 4)).toBeUndefined();
  });

  it("parseBoundedInt rounds in-range numbers and rejects the rest", () => {
    expect(parseBoundedInt("87.6", 0, 100)).toBe(88);
    expect(parseBoundedInt("0", 0, 100)).toBe(0);
    expect(parseBoundedInt("abc", 0, 100)).toBeUndefined();
    expect(parseBoundedInt("101", 0, 100)).toBeUndefined();
    expect(parseBoundedInt("", 0, 100)).toBeUndefined();
    expect(parseBoundedInt("Infinity", 0, 100)).toBeUndefined();
  });
});
