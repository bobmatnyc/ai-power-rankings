/**
 * #513: /api/og fetched any caller-supplied `logo` URL server-side.
 *
 * Why: the route put the public `logo` param into `<img src>`, and Satori fetches it. Any caller
 * could make the server request a URL of its choosing, and a relative, dead or malformed value
 * threw while the PNG streamed, so the route answered 500. Tool pages sent `logo_url` there.
 * What: calls the GET handler with hostile `logo` values, reads the full body, asserts a PNG and
 * no fetch to the caller's host; asserts tool metadata builds an og:image URL without `logo`.
 * Test: this file.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

vi.mock("../../lib/tools/tool-page-request", () => ({ findToolBySlug: async () => null }));

import { GET } from "../../app/api/og/route";
import { generateGeneralOGImageUrl } from "../../lib/og-utils";
import { generateToolMetadata } from "../../lib/seo/utils";
import type { Tool } from "../../types/database";

const BASE = "http://localhost:3000";
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#513 /api/og ignores the logo param", () => {
  it.each([
    ["unreachable", "http://127.0.0.1:1/x.png"],
    ["relative", "/tool-icons/cursor.png"],
    ["malformed", "notaurl"],
    ["broken URL syntax", "http://["],
    ["protocol-relative host", "//attacker.example/x.png"],
    ["userinfo host", "https://localhost:3000@attacker.example/x.png"],
    ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
  ])("%s logo renders a PNG without fetching it", async (_label, logo) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const url = `${BASE}/api/og?title=Cursor&subtitle=code-editor&logo=${encodeURIComponent(logo)}`;
    const response = await GET(new Request(url) as unknown as NextRequest);
    expect(response.status, logo).toBe(200);
    expect(response.headers.get("content-type"), logo).toBe("image/png");
    // Rendering happens while the body streams; a failed logo fetch rejects here.
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Array.from(bytes.slice(0, 4)), logo).toEqual(PNG_MAGIC);
    const requested = fetchSpy.mock.calls.map(([input]) => String(input instanceof Request ? input.url : input));
    expect(requested.filter((u) => /127\.0\.0\.1|attacker\.example|169\.254|tool-icons|notaurl/.test(u))).toEqual([]);
  }, 30_000);

  it("generateGeneralOGImageUrl sends no logo", () => {
    const url = generateGeneralOGImageUrl({ title: "Cursor", logo: "https://x.example/l.png" } as never, BASE);
    expect(new URL(url).searchParams.has("logo")).toBe(false);
  });
});

describe("#513 tool pages build an og:image URL without logo", () => {
  it("drops logo_url and keeps title and subtitle", () => {
    const tool = {
      id: "1",
      slug: "cursor",
      name: "Cursor",
      description: "An editor.",
      category: "code-editor",
      status: "active",
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
      info: { metadata: { logo_url: "https://cdn.example/cursor.webp" } },
    } as unknown as Tool;
    const meta = generateToolMetadata(tool, "en");
    const images = meta.openGraph?.images as Array<{ url: string }>;
    const og = new URL(images[0]!.url, BASE);
    expect(og.pathname).toBe("/api/og");
    expect(og.searchParams.get("title")).toBe("Cursor");
    expect(og.searchParams.get("subtitle")).toBe("code-editor");
    expect(og.searchParams.has("logo")).toBe(false);
  });
});
