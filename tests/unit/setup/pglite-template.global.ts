/**
 * Vitest global setup: dump one initialised PGlite cluster for the whole run (#502).
 *
 * Why: initdb is the expensive part of a PGlite database. Running it once here instead
 *   of once per test keeps PGlite setup cheap when every core runs a test file.
 * What: creates an empty PGlite database, dumps its data directory (uncompressed, so
 *   loading it costs no gunzip) to a temp file, provides the path to the workers as
 *   `pgliteTemplatePath`, and deletes the file when the run ends.
 * Test: tests/unit/fixtures/pglite-template.ts reads it; every PGlite test exercises it.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { TestProject } from "vitest/node";
// Type-only: brings in the ProvidedContext.pgliteTemplatePath declaration without loading
// the worker-side module (it imports `vitest`) into the main process.
import type {} from "../fixtures/pglite-template";

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const seed = await PGlite.create();
  const dump = await seed.dumpDataDir("none");
  await seed.close();

  const dir = await mkdtemp(path.join(tmpdir(), "pglite-template-"));
  const file = path.join(dir, "datadir.tar");
  await writeFile(file, Buffer.from(await dump.arrayBuffer()));
  project.provide("pgliteTemplatePath", file);

  return async () => {
    await rm(dir, { recursive: true, force: true });
  };
}
