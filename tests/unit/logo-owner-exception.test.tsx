// @vitest-environment jsdom
/**
 * ai-T26: the official Cursor and Claude Code icons, shown by owner decision of 27 December 2026.
 * The render and lint cases use a fixture manifest, so taking an icon down (deleting its entry and
 * file) needs no edit here; the last block checks whatever the shipped manifest still records.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../i18n/dictionaries/en.json";
import { lintLogos } from "../../lib/logos/lint";

const state = vi.hoisted(() => ({ manifest: { version: 1, logos: [] as unknown[], owner_exceptions: [] as unknown[] } }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock("../../lib/analytics/track", () => ({ trackEvent: vi.fn(), linkDomain: () => "" }));
vi.mock("../../components/tools/tool-detail-tabs", () => ({ ToolDetailTabs: () => null }));
vi.mock("../../data/logos/manifest.json", () => ({ default: state.manifest }));

const repo = path.resolve(__dirname, "../..");
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const BYTES = "fixture bytes, not a real mark";

const exception = (tool: string, over: Record<string, unknown> = {}) => ({
  tool,
  file: `public/logos/${tool}.png`,
  owner_decision_date: "2026-12-27",
  owner_decision_ref: "owner decision of 27 December 2026",
  source_url: "https://example.invalid/brand",
  terms_url: "https://example.invalid/terms",
  fetched_at: "2026-12-26",
  sha256: sha(BYTES),
  note: "fixture",
  ...over,
});
const BOTH = [exception("cursor"), exception("claude-code")];

const roots: string[] = [];
beforeEach(() => {
  vi.resetModules();
  state.manifest.logos = [];
  state.manifest.owner_exceptions = [...BOTH];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const imgPaths = (c: HTMLElement) =>
  [...c.querySelectorAll("img")].map((i) => new URL(i.getAttribute("src") ?? "", "http://localhost").pathname);

const toolRow = (name: string, slug: string, logo: string) => ({
  rank: 1,
  tool: { id: "t1", slug, name, category: "code-editor", status: "active", logo },
  scores: { overall: 70, agentic_capability: 7, innovation: 7 },
  metrics: {},
});

/** Renders one tool in a view that passes its stored logo. The board stores `/tool-icons/`, the detail API `/tools/`. */
const VIEWS: Record<string, (name: string, slug: string) => Promise<HTMLElement>> = {
  "rankings list": async (name, slug) => {
    const { Standings } = await import("../../components/ranking/standings");
    const rows = [toolRow(name, slug, `/tool-icons/${slug}.png`)];
    return render(<Standings rows={rows as never} lang="en" dict={en as never} />).container;
  },
  "rankings card": async (name, slug) => {
    const { RankingCard } = await import("../../components/ranking/ranking-card");
    return render(<RankingCard ranking={toolRow(name, slug, `/tool-icons/${slug}.png`)} showDetails={false} />).container;
  },
  "hero card": async (name, slug) => {
    const { HeroCard } = await import("../../components/ranking/hero-card");
    return render(<HeroCard ranking={toolRow(name, slug, `/tool-icons/${slug}.png`)} index={0} />).container;
  },
  "detail page": async (name, slug) => {
    const tool = { id: "t1", slug, name, category: "code-editor", status: "active", info: {}, logo_url: `/tools/${slug}.png` };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ tool }), { status: 200 })));
    const { ToolDetailClient } = await import("../../app/[lang]/tools/[slug]/tool-detail-client");
    const { container } = render(<ToolDetailClient slug={slug} lang="en" dict={en as never} />);
    await screen.findByRole("heading", { level: 1, name });
    return container;
  },
};
const viewNames = Object.keys(VIEWS);

async function icon(name: string, slug: string, logo?: string) {
  const { ToolIcon } = await import("../../components/ui/tool-icon");
  return render(<ToolIcon name={name} slug={slug} logo={logo} />).container;
}

describe.each([
  ["Cursor", "cursor", "Anysphere"],
  ["Claude Code", "claude-code", "Anthropic"],
])("%s official icon", (name, slug, vendorName) => {
  it.each(viewNames)("is shown on the %s, unclipped, with the product name", async (view) => {
    const container = await VIEWS[view]!(name, slug);
    expect(imgPaths(container)).toEqual([`/logos/${slug}.png`]);
    const img = container.querySelector("img")!;
    expect(img.getAttribute("alt")).toBe(`${name} icon`);
    expect(img.className).not.toMatch(/rounded|object-cover|filter|invert/);
  });

  it("falls back to initials when the image fails to load", async () => {
    const container = await icon(name, slug, `/tool-icons/${slug}.png`);
    expect(imgPaths(container)).toEqual([`/logos/${slug}.png`]);
    fireEvent.error(container.querySelector("img")!);
    expect(imgPaths(container)).toEqual([]);
    expect(screen.getByRole("img", { name: vendorName }).textContent).toBe("AN");
  });

  it("returns to the previous icon when only its entry is removed", async () => {
    state.manifest.owner_exceptions = BOTH.filter((e) => e.tool !== slug);
    const container = await icon(name, slug, `/tool-icons/${slug}.png`);
    expect(imgPaths(container)).toEqual([`/tool-icons/${slug}.png`]);
    expect(container.querySelector("img")!.className).toContain("rounded-lg");
    cleanup();
    const other = slug === "cursor" ? "claude-code" : "cursor";
    expect(imgPaths(await icon("Other", other, `/tool-icons/${other}.png`))).toEqual([`/logos/${other}.png`]);
  });

  it("is not shown by a view that passes no stored logo (tools list, news)", async () => {
    expect(imgPaths(await icon(name, slug))).toEqual([]);
  });
});

describe("every other tool", () => {
  const others = [
    ["Claude Artifacts", "claude-artifacts"],
    ["GitHub Copilot", "github-copilot"],
    ["Made Up Tool", "made-up-tool"],
  ] as const;
  const cases = others.flatMap(([name, slug]) => viewNames.map((view) => [name, slug, view] as const));
  it.each(cases)("%s (%s) renders the same on the %s with and without the exceptions", async (name, slug, view) => {
    const withExceptions = (await VIEWS[view]!(name, slug)).innerHTML;
    cleanup();
    vi.resetModules();
    state.manifest.owner_exceptions = [];
    expect((await VIEWS[view]!(name, slug)).innerHTML).toBe(withExceptions);
    expect(withExceptions).not.toContain("/logos/");
  });
});

/** Builds a fixture repo with the given exceptions and a file for each named tool. */
function fixture(owner_exceptions: unknown[], files: string[], logos: unknown[] = []) {
  const root = mkdtempSync(path.join(tmpdir(), "logo-exception-"));
  roots.push(root);
  mkdirSync(path.join(root, "data/logos"), { recursive: true });
  mkdirSync(path.join(root, "public/logos"), { recursive: true });
  writeFileSync(path.join(root, "data/logos/manifest.json"), JSON.stringify({ version: 1, logos, owner_exceptions }));
  for (const f of files) writeFileSync(path.join(root, "public/logos", `${f}.png`), BYTES);
  return root;
}
const lint = (...args: Parameters<typeof fixture>) => lintLogos(fixture(...args)).join("\n");

describe("lintLogos with owner exceptions", () => {
  it("passes both, one alone, or none, when entries and files agree", () => {
    expect(lint(BOTH, ["cursor", "claude-code"])).toBe("");
    expect(lint([exception("claude-code")], ["claude-code"])).toBe("");
    expect(lint([], [])).toBe("");
  });

  it("fails when only the entry or only the file is removed", () => {
    expect(lint([], ["cursor"])).toMatch(/cursor\.png: no manifest entry/);
    expect(lint([exception("cursor")], [])).toMatch(/cursor\.png is missing/);
  });

  it("fails when the file's hash changes", () => {
    const root = fixture([exception("cursor")], ["cursor"]);
    writeFileSync(path.join(root, "public/logos/cursor.png"), "altered");
    expect(lintLogos(root).join("\n")).toMatch(/cursor: sha256 .* does not match/);
  });

  it.each(Object.keys(exception("cursor")))("fails when %s is absent or empty", (field) => {
    const { [field]: _omit, ...rest } = exception("cursor") as Record<string, unknown>;
    expect(lint([rest], ["cursor"])).toMatch(new RegExp(`owner_exceptions\\.0\\.${field}`));
    expect(lint([exception("cursor", { [field]: "" })], ["cursor"])).toMatch(new RegExp(`owner_exceptions\\.0\\.${field}`));
  });

  it.each(["claude-artifacts", "github-copilot", "anthropic"])("fails an exception for %s", (tool) => {
    expect(lint([exception(tool)], [tool])).toMatch(/owner_exceptions\.0\.tool/);
  });

  it("fails an exception that claims a status, repeats a tool, or leaves public/logos", () => {
    expect(lint([exception("cursor", { status: "permitted" })], ["cursor"])).toMatch(/status/);
    expect(lint([exception("cursor"), exception("cursor")], ["cursor"])).toMatch(/tool is listed twice/);
    expect(lint([exception("cursor", { file: "public/tool-icons/cursor.png" })], [])).toMatch(/must be under public\/logos/);
    expect(lint([exception("cursor", { file: "public/logos/../x.png" })], [])).toMatch(/not a normalised/);
  });
});

describe("the shipped owner exceptions", () => {
  const PINNED: Record<string, string> = {
    cursor: "3a76e431d6b2ea68fafbf613c1b0d04264cb0ef1034d7197f82421d8ad388b86",
    "claude-code": "e8dba9ae740e482533638ba1f4a45f6dc79cf0695428977f085d210781ae094b",
  };

  it("lint clean, hold the vendor's original bytes and carry the owner decision", () => {
    expect(lintLogos(repo)).toEqual([]);
    const shipped = JSON.parse(readFileSync(path.join(repo, "data/logos/manifest.json"), "utf8"));
    for (const e of shipped.owner_exceptions ?? []) {
      expect(sha(readFileSync(path.join(repo, e.file)))).toBe(PINNED[e.tool]);
      expect([e.owner_decision_date, e.owner_decision_ref, e.fetched_at]).toEqual(["2026-12-27", "owner decision of 27 December 2026", "2026-12-26"]);
      expect(e.note).toMatch(/owner decision, not under a vendor grant/);
    }
  });
});
