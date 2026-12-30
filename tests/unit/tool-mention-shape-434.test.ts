/**
 * #434: every tool-mention reader accepts both stored shapes.
 *
 * Why: older rows store bare name strings; ingestion stores `{ tool, raw_tool }`
 * objects (#187, #432). The readers that assumed strings — the news detail
 * view and the JSONB lookups — read objects too, while old string rows keep
 * rendering and matching. The admin `saveAsArticle` path this file also
 * covered was removed with the site admin (ar-Tfi).
 * What: checks the name readers and the detail view's tool lookup on both
 * shapes; runs `toolMentionMatches` on PGlite against string, `{tool}`,
 * `{name}` and non-matching rows.
 * Test: `npx vitest run tests/unit/tool-mention-shape-434.test.ts`. No network;
 * PGlite in memory, no real database.
 */
import { freshPGlite } from "./fixtures/pglite-template";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { resolveMentionedTools } from "../../components/news/news-detail-content";
import { articles } from "../../lib/db/article-schema";
import { toolMentionMatches } from "../../lib/db/tool-mention-match";
import { toolMentionName, toolMentionNames } from "../../lib/tool-mention-shape";

describe("toolMentionName / toolMentionNames read both shapes (#434)", () => {
  it.each([
    ["a bare string (old row)", "Cursor", "Cursor"],
    ["a {tool, raw_tool} object", { tool: "GitHub Copilot", raw_tool: "VS Code Copilot" }, "GitHub Copilot"],
    ["a {name} object", { name: " Cursor " }, "Cursor"],
    ["an object with neither", { context: "x" }, null],
    ["an empty string", "  ", null],
    ["null", null, null],
  ])("%s", (_label, mention, expected) => {
    expect(toolMentionName(mention)).toBe(expected);
  });

  it("joins a mixed array and ignores a non-array", () => {
    expect(toolMentionNames(["Cursor", { tool: "GitHub Copilot", raw_tool: "Copilot" }, {}]).join(", ")).toBe(
      "Cursor, GitHub Copilot"
    );
    expect(toolMentionNames(undefined)).toEqual([]);
  });
});

describe("news detail view resolves both shapes to tools (#434)", () => {
  const tools = [
    { id: "1", slug: "cursor", name: "Cursor" },
    { id: "2", slug: "github-copilot", name: "GitHub Copilot", info: { website: "https://github.com" } },
  ];

  it("a string row and an object row show the same tools", () => {
    const fromStrings = resolveMentionedTools(["cursor", "GitHub Copilot", "Nope"], tools);
    const fromObjects = resolveMentionedTools(
      [{ tool: "Cursor", raw_tool: "cursor ide" }, { tool: "GitHub Copilot", raw_tool: "VS Code Copilot" }, { tool: "Nope" }],
      tools
    );
    expect(fromStrings.map((t) => t.slug)).toEqual(["cursor", "github-copilot"]);
    expect(fromObjects).toEqual(fromStrings);
    expect(fromObjects[1]!.website).toBe("https://github.com");
  });
});

describe("toolMentionMatches matches every stored shape on Postgres (#434)", () => {
  it("string, {tool} and {name} rows match; other rows do not", async () => {
    const db = await freshPGlite();
    await db.exec(`CREATE TABLE articles (id text PRIMARY KEY, tool_mentions jsonb)`);
    const rows: Array<[string, unknown]> = [
      ["string-row", ["Cursor", "Other"]],
      ["tool-row", [{ tool: "Cursor", raw_tool: "cursor ide", relevance: 0.9 }]],
      ["name-row", [{ name: "Cursor" }]],
      ["other-row", ["GitHub Copilot", { tool: "Windsurf" }]],
      ["empty-row", []],
    ];
    for (const [id, mentions] of rows) {
      await db.query(`INSERT INTO articles (id, tool_mentions) VALUES ($1, $2::jsonb)`, [id, JSON.stringify(mentions)]);
    }
    const q = new PgDialect().sqlToQuery(
      sql`SELECT id FROM articles WHERE ${toolMentionMatches(articles.toolMentions, "Cursor")} ORDER BY id`
    );
    const { rows: hit } = await db.query<{ id: string }>(q.sql, q.params as unknown[]);
    expect(hit.map((r) => r.id)).toEqual(["name-row", "string-row", "tool-row"]);
    await db.close();
  });
});
