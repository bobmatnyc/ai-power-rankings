/**
 * #606: the image in a tool page's structured data is a file that is served, or is absent.
 *
 * Runs the real page, JSON-LD builder, logo manifest and vendor map; only the tool row and the
 * database are stubbed (the page's other reads fail soft, as in production).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import vendorMap from "../../data/logos/tool-vendor.json";

const state = vi.hoisted(() => ({ tool: {} as Record<string, unknown> }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ unstable_cache: <R,>(fn: () => Promise<R>) => fn }));
vi.mock("../../lib/db/connection", () => ({ getDb: () => null }));
vi.mock("../../lib/tools/tool-page-request", () => ({ findToolBySlug: async () => state.tool }));
vi.mock("../../app/[lang]/tools/[slug]/tool-detail-client", () => ({ ToolDetailClient: () => null }));

vi.setConfig({ testTimeout: 60_000 }); // the first test imports the whole page

const ORIGIN = "https://made-up.invalid";
const publicDir = path.resolve(__dirname, "../../public");

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", ORIGIN);
  for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The SoftwareApplication JSON-LD in the page's server HTML. */
async function toolSchema(slug: string, logo_url: string | null): Promise<Record<string, unknown>> {
  state.tool = { id: "t1", slug, name: slug, category: "code-editor", kind: "harness", status: "active", info: {}, logo_url };
  const { default: Page } = (await import("../../app/[lang]/tools/[slug]/page")) as unknown as {
    default: (p: { params: Promise<{ lang: string; slug: string }> }) => Promise<ReactElement>;
  };
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ lang: "en", slug }) }));
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]!));
  const schema = blocks.find((b) => b["@type"] === "SoftwareApplication");
  expect(schema?.name).toBe(slug); // the block rendered, so a missing image is a real omission
  return schema;
}

const isServedPng = (image: string) => {
  const file = path.join(publicDir, image.slice(ORIGIN.length));
  return image.startsWith(`${ORIGIN}/`) && existsSync(file) && readFileSync(file).subarray(1, 4).toString() === "PNG";
};

describe("#606 tool page structured data image", () => {
  it.each(["claude-code", "cursor"])("%s names the official icon file its page shows", async (slug) => {
    const { image } = await toolSchema(slug, `/tools/${slug}.png`);
    expect(image).toBe(`${ORIGIN}/logos/${slug}.png`);
    expect(isServedPng(String(image))).toBe(true);
  });

  it.each([
    ["cline", "/tools/cline.png"],
    ["made-up-tool", "/tools/made-up-tool.png"],
    ["made-up-tool", "/tool-icons/made-up-tool.png"],
    ["made-up-tool", "https://made-up.invalid/logo.png"],
    ["made-up-tool", null],
  ])("%s with stored logo %s has no image", async (slug, stored) => {
    expect(await toolSchema(slug, stored)).not.toHaveProperty("image");
  });

  it("names no missing file for any tool the repository knows", async () => {
    const slugs = new Set([
      ...Object.keys(vendorMap.tools),
      ...readdirSync(path.join(publicDir, "tool-icons")).map((f) => path.parse(f).name),
    ]);
    expect(slugs.size).toBeGreaterThan(50);
    const missing: string[] = [];
    for (const slug of slugs) {
      const { image } = await toolSchema(slug, `/tools/${slug}.png`);
      if (image !== undefined && !isServedPng(String(image))) missing.push(`${slug}: ${String(image)}`);
    }
    expect(missing).toEqual([]);
  });
});
