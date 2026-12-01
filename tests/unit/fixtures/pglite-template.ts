/**
 * Fresh PGlite databases restored from one pre-initialised cluster (#502).
 *
 * Why: `new PGlite()` runs initdb in WASM, about 300 ms of CPU per database. The suite
 *   builds hundreds of databases, and when every core runs a test file those initdb
 *   runs starve each other until a hook or test passes its timeout (#502).
 * What: `freshPGlite()` returns a new, empty, ready database. It loads the data directory
 *   that tests/unit/setup/pglite-template.global.ts dumped once per run, so no test pays
 *   for initdb. Each call returns its own instance; nothing is shared between databases.
 * Test: every PGlite test under tests/unit uses it, for example
 *   tests/unit/tool-status-column-331.test.ts and tests/unit/tool-mention-shape-434.test.ts.
 */

import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { inject } from "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /** Path of the template data directory dumped by pglite-template.global.ts. */
    pgliteTemplatePath: string;
  }
}

let template: Promise<Blob> | undefined;

async function readTemplate(): Promise<Blob> {
  const file = inject("pgliteTemplatePath");
  if (!file) {
    throw new Error(
      "pglite-template: no template path provided; vitest.config.ts must list tests/unit/setup/pglite-template.global.ts in globalSetup"
    );
  }
  return new Blob([await readFile(file)]);
}

/** A new, empty PGlite database, equivalent to `new PGlite()` after `waitReady`. */
export async function freshPGlite(): Promise<PGlite> {
  template ??= readTemplate();
  return PGlite.create({ loadDataDir: await template });
}
