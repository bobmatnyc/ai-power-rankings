// @vitest-environment jsdom
/**
 * #592: the Cursor and Claude Code detail pages show the rankings icon, with and without their
 * owner exception (ai-T26); every other detail page keeps the stored path (a 404, so initials); alt
 * text says "logo" only for a permitted vendor mark. The real ToolIcon, RankingCard,
 * ToolDetailClient and board loader run; only the reads and the logo manifest are stubbed.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../i18n/dictionaries/en.json";

const state = vi.hoisted(() => ({ tool: {} as Record<string, unknown>, logos: [] as unknown[], exceptions: [] as unknown[] }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock("../../components/tools/tool-detail-tabs", () => ({ ToolDetailTabs: () => null }));
vi.mock("../../data/logos/manifest.json", () => ({
  default: { version: 1, logos: state.logos, owner_exceptions: state.exceptions },
}));
vi.mock("../../lib/db/connection", () => ({ getDb: () => ({}) }));
vi.mock("../../lib/db/repositories/rankings.repository", () => ({
  rankingsRepository: { getCurrentRankings: async () => ({ data: [{ tool_id: "t1", rank: 1, score: 70 }] }) },
}));
vi.mock("../../lib/db/repositories/tools.repository", () => ({
  ToolsRepository: class {
    async findForRankingEntries(refs: unknown[]) {
      return refs.map(() => state.tool);
    }
  },
}));

beforeEach(() => {
  vi.resetModules();
  state.logos.length = 0; // mutated in place: the manifest mock keeps these arrays
  state.exceptions.length = 0;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function storeTool(name: string, slug: string, logo_url: string) {
  state.tool = { id: "t1", db_id: "t1", slug, name, category: "code-editor", kind: "harness", status: "active", info: {}, logo_url };
}

const imagePaths = (c: HTMLElement) =>
  [...c.querySelectorAll("img")].map((i) => new URL(i.getAttribute("src") ?? "", "http://localhost").pathname);

async function renderDetail() {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ tool: state.tool }), { status: 200 })));
  const { ToolDetailClient } = await import("../../app/[lang]/tools/[slug]/tool-detail-client");
  const view = render(<ToolDetailClient slug={String(state.tool["slug"])} lang="en" dict={en as never} />);
  await screen.findByRole("heading", { level: 1, name: String(state.tool["name"]) });
  return view;
}

async function renderRankingRow() {
  const { loadCurrentRankings } = await import("../../lib/rankings/current-rankings");
  const { RankingCard } = await import("../../components/ranking/ranking-card");
  const board = await loadCurrentRankings("harness");
  return render(<RankingCard ranking={board!.rankings[0] as never} showDetails={false} />);
}

/** A manifest record for a vendor; no file unless `file` is given. */
const vendorRecord = (vendor: string, status: string, file: string | null = null) => ({
  vendor,
  status,
  file,
  sha256: file ? "a".repeat(64) : null,
  source_url: "https://example.invalid/brand",
  terms_url: "https://example.invalid/terms",
  terms_note: "fixture",
  fetched_at: "2026-01-01",
});

const ownerException = (tool: string) => ({
  tool,
  file: `public/logos/${tool}.png`,
  owner_decision_date: "2026-12-27",
  owner_decision_ref: "fixture",
  source_url: "https://example.invalid/brand",
  terms_url: "https://example.invalid/terms",
  fetched_at: "2026-12-26",
  sha256: "b".repeat(64),
  note: "fixture",
});

const altOf = (c: HTMLElement) => c.querySelector("img")?.getAttribute("alt");

describe.each([
  ["Cursor", "cursor", "anysphere", "Anysphere"],
  ["Claude Code", "claude-code", "anthropic", "Anthropic"],
])("%s detail page", (name, slug, vendor, vendorName) => {
  beforeEach(() => storeTool(name, slug, `/tools/${slug}.png`));

  it("shows the official icon, as the rankings do, named by the tool", async () => {
    state.exceptions.push(ownerException(slug));
    state.logos.push(vendorRecord(vendor, "permitted", `public/logos/${vendor}.png`)); // the exception still wins
    const detail = (await renderDetail()).container;
    expect([imagePaths(detail), altOf(detail)]).toEqual([[`/logos/${slug}.png`], `${name} icon`]);
    cleanup();
    const ranking = (await renderRankingRow()).container;
    expect([imagePaths(ranking), altOf(ranking)]).toEqual([[`/logos/${slug}.png`], `${name} icon`]);
  });

  it("shows the same icon as the rankings without its owner exception", async () => {
    const detail = imagePaths((await renderDetail()).container);
    cleanup();
    const ranking = imagePaths((await renderRankingRow()).container);
    expect(ranking).toEqual([`/tool-icons/${slug}.png`]);
    expect(detail).toEqual(ranking);
    expect(existsSync(path.resolve(__dirname, "../../public/tool-icons", `${slug}.png`))).toBe(true);
  });

  it("names the artwork by the tool, not as a vendor logo", async () => {
    const { container } = await renderDetail();
    expect(altOf(container)).toBe(`${name} icon`);
  });

  it.each([
    ["monogram", null],
    ["reference-only", `data/logos/reference/${vendor}.svg`],
  ])("shows no image once the vendor has a %s record", async (status, file) => {
    state.logos.push(vendorRecord(vendor, status, file));
    const { container } = await renderDetail();
    expect(imagePaths(container)).toEqual([]);
    expect(screen.getByRole("img", { name: vendorName })).toBeTruthy();
  });

  it("says logo for a permitted vendor file", async () => {
    state.logos.push(vendorRecord(vendor, "permitted", `public/logos/${vendor}.png`));
    const { container } = await renderDetail();
    expect(imagePaths(container)).toEqual([`/logos/${vendor}.png`]);
    expect(altOf(container)).toBe(`${vendorName} logo`);
  });
});

// The files exist, but these vendors' terms are not recorded, so the pages stay as before #592.
describe.each([
  ["GitHub Copilot", "github-copilot", "GitHub", "GH"],
  ["Qwen Code", "qwen-code", "Alibaba Cloud", "AC"],
  ["Claude Artifacts", "claude-artifacts", "Claude Artifacts", "CA"],
])("%s detail page", (name, slug, label, initials) => {
  beforeEach(() => storeTool(name, slug, `/tools/${slug}.png`));

  it("keeps the stored path and ends at initials", async () => {
    const { container } = await renderDetail();
    expect(imagePaths(container)).toEqual([`/tools/${slug}.png`]);
    expect(existsSync(path.resolve(__dirname, "../../public/tools", `${slug}.png`))).toBe(false);
    fireEvent.error(container.querySelector("img")!);
    expect(imagePaths(container)).toEqual([]);
    expect(screen.getByRole("img", { name: label }).textContent).toBe(initials);
  });

  it("keeps its rankings icon, named by the tool", async () => {
    const { container } = await renderRankingRow();
    expect(imagePaths(container)).toEqual([`/tool-icons/${slug}.png`]);
    expect(altOf(container)).toBe(`${name} icon`);
  });
});

describe("detail page for a tool with no icon file", () => {
  it("falls back to initials when the image fails to load", async () => {
    storeTool("Made Up Tool", "made-up-tool", "/tools/made-up-tool.png");
    const { container } = await renderDetail();
    fireEvent.error(container.querySelector("img")!);
    expect(imagePaths(container)).toEqual([]);
    expect(screen.getByRole("img", { name: "Made Up Tool" }).textContent).toBe("MU");
  });
});
