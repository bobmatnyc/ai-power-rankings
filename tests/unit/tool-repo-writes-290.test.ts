/**
 * #290: tool repository writes that match no row, and non-UUID id lookups, on PGlite.
 *
 * Why: `deleteFromDb` and `updateScoring` matched `data->>'id'`, so a row with no
 *   `data.id` was never touched while `deleteFromDb` still answered true; and a
 *   non-UUID id reached the uuid column, so Postgres threw and the routes answered 500.
 * What: runs the real ToolsRepository over a PGlite `tools` table (only `getDb` is
 *   replaced). The admin tools route this file also covered was removed with the site
 *   admin (ar-Tfi).
 * Test: `npx vitest run tests/unit/tool-repo-writes-290.test.ts`. No server, no network.
 */

import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkedDb } from "./fixtures/tool-links-183-fixture";

const { getDb, holder } = vi.hoisted(() => {
  const holder = { db: null as unknown };
  return { getDb: vi.fn(() => holder.db), holder };
});
vi.mock("../../lib/db/connection", () => ({ getDb }));

import { ToolsRepository } from "../../lib/db/repositories/tools.repository";

vi.setConfig({ testTimeout: 60_000 });

const MISSING_UUID = "00000000-0000-4000-8000-000000000000";
const NOT_A_UUID = "not-a-uuid";

let pg: PGlite;
let repo: ToolsRepository;
let cursorId: string;

beforeEach(async () => {
  let db: unknown;
  ({ pg, db } = await linkedDb([
    { slug: "cursor", name: "Cursor", kind: "harness" }, // no data.id
    { slug: "legacy", name: "Legacy", kind: "harness" }, // non-UUID data.id
    { slug: "other", name: "Other", kind: "harness" }, // no data.id
  ]));
  await pg.query(`UPDATE public."tools" SET data = '{"id":"tool-legacy"}' WHERE slug = 'legacy'`);
  holder.db = db;
  repo = new ToolsRepository();
  cursorId = await idOf("cursor");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await pg.close();
});

async function idOf(slug: string): Promise<string> {
  const { rows } = await pg.query<{ id: string }>(`SELECT id FROM public."tools" WHERE slug = $1`, [slug]);
  return rows[0]!.id;
}
async function count(): Promise<number> {
  const { rows } = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM public."tools"`);
  return rows[0]!.n;
}

describe("#290 findById", () => {
  it("returns null for a non-UUID id instead of throwing", async () => {
    await expect(repo.findById(NOT_A_UUID)).resolves.toBeNull();
  });

  it("still finds a row by UUID and a legacy row by its non-UUID data.id", async () => {
    expect((await repo.findById(cursorId))?.slug).toBe("cursor");
    expect((await repo.findById("tool-legacy"))?.slug).toBe("legacy");
  });

  it("findByIds tolerates a non-UUID id next to a UUID", async () => {
    const found = await repo.findByIds([NOT_A_UUID, cursorId]);
    expect(found.map((t) => t.slug)).toEqual(["cursor"]);
  });

  it("findByIds binds ids: a quote-bearing id matches nothing and does not throw", async () => {
    const found = await repo.findByIds([`x') OR ('1'='1`, cursorId]);
    expect(found.map((t) => t.slug)).toEqual(["cursor"]);
  });

  it("findByIds still resolves a legacy data.id", async () => {
    const found = await repo.findByIds(["tool-legacy", cursorId]);
    expect(found.map((t) => t.slug).sort()).toEqual(["cursor", "legacy"]);
  });
});

describe("#290 deleteById", () => {
  it("deletes a row that has no data.id, by its UUID, and only that row", async () => {
    await expect(repo.deleteById(cursorId)).resolves.toBe(true);
    expect(await count()).toBe(2);
    expect(await repo.findBySlug("cursor")).toBeNull();
  });

  it("deletes a legacy row by its non-UUID data.id", async () => {
    await expect(repo.deleteById("tool-legacy")).resolves.toBe(true);
    expect(await repo.findBySlug("legacy")).toBeNull();
  });

  it.each([
    ["an unknown UUID", MISSING_UUID],
    ["a non-UUID id", NOT_A_UUID],
  ])("returns false for %s and deletes nothing", async (_label, id) => {
    await expect(repo.deleteById(id)).resolves.toBe(false);
    expect(await count()).toBe(3);
  });
});

describe("#290 updateScoring", () => {
  const scores = { baseline_score: { overall: 1 }, current_score: { overall: 2 } };

  it("scores a row that has no data.id", async () => {
    const row = await repo.updateScoring(cursorId, scores);
    expect(row?.slug).toBe("cursor");
    expect(row?.current_score).toEqual({ overall: 2 });
    const { rows } = await pg.query<{ current_score: unknown }>(
      `SELECT current_score FROM public."tools" WHERE slug = 'cursor'`
    );
    expect(rows[0]?.current_score).toEqual({ overall: 2 });
  });

  it.each([
    ["an unknown UUID", MISSING_UUID],
    ["a non-UUID id", NOT_A_UUID],
  ])("returns null for %s", async (_label, id) => {
    await expect(repo.updateScoring(id, scores)).resolves.toBeNull();
  });
});
