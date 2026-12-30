/**
 * Vendor-logo provenance manifest: schema, validation and the public-URL helper (L1).
 *
 * Why: a vendor mark may be shown only where its terms allow it. Every file under
 *   `public/logos/` therefore needs a recorded source, terms and hash, and a vendor whose
 *   terms forbid the mark is shown as a monogram with no file (D82). The check must run in
 *   CI, so the rules live in code, not in a review habit. The one exception (ai-T26,
 *   owner decision of 27 December 2026) is `owner_exceptions`: the official Cursor and Claude
 *   Code icons are shown by owner decision, not under a vendor grant, so they are never `permitted`.
 * What: `logoManifestSchema` (zod) types `data/logos/manifest.json`; `validateManifest`
 *   returns one message per problem instead of throwing, so the lint reports all of them;
 *   `permittedLogoUrl` maps a vendor to the public URL of its `permitted` file;
 *   `ownerExceptionUrl` maps a tool to the public URL of its owner-exception file.
 * Test: `tests/unit/logo-lint.test.ts`, `tests/unit/vendor-map.test.ts`,
 *   `tests/unit/logo-owner-exception.test.tsx`.
 */

import { z } from "zod";

export const LOGO_STATUSES = ["permitted", "reference-only", "monogram"] as const;
export type LogoStatus = (typeof LOGO_STATUSES)[number];

/** Directory, relative to the repo root, that holds vendor marks and nothing else. */
export const LOGOS_DIR = "public/logos";

/** Where a `reference-only` file lives. Outside `public/`, so a mark we may not show is never served. */
export const REFERENCE_DIR = "data/logos/reference";

const nonEmpty = z.string().trim().min(1);
const kebab = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a kebab-case slug");
const LOGO_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

export const logoEntrySchema = z.object({
  vendor: kebab,
  /** Repo-relative path: `public/logos/` for `permitted`, `data/logos/reference/` for `reference-only`; null only for `monogram`. */
  file: nonEmpty.nullable(),
  source_url: nonEmpty,
  terms_url: nonEmpty,
  terms_note: nonEmpty,
  /** ISO calendar date, `YYYY-MM-DD`. */
  fetched_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be an ISO date (YYYY-MM-DD)"),
  /** Lower-case hex SHA-256 of the file; null only for a `monogram` entry. */
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "must be 64 lower-case hex characters")
    .nullable(),
  status: z.enum(LOGO_STATUSES),
});
export type LogoEntry = z.infer<typeof logoEntrySchema>;

/**
 * The only tools an owner exception may name (ai-T26, owner decision of 27 December 2026).
 * A new one needs a new owner decision.
 */
export const OWNER_EXCEPTION_TOOLS = ["cursor", "claude-code"] as const;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be an ISO date (YYYY-MM-DD)");
const httpsUrl = z.string().regex(/^https:\/\/\S+$/, "must be an https URL");

/** An official icon shown by owner decision, not under a vendor grant. Strict: it takes no `status`. */
export const ownerExceptionSchema = z.strictObject({
  tool: z.enum(OWNER_EXCEPTION_TOOLS),
  /** Repo-relative path under `public/logos/`. */
  file: nonEmpty,
  owner_decision_date: isoDate,
  owner_decision_ref: nonEmpty,
  source_url: httpsUrl,
  terms_url: httpsUrl,
  fetched_at: isoDate,
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "must be a lower-case hex SHA-256"),
  note: nonEmpty,
});

export const logoManifestSchema = z.object({
  version: z.literal(1),
  logos: z.array(logoEntrySchema),
  owner_exceptions: z.array(ownerExceptionSchema).optional(),
});
export type LogoManifest = z.infer<typeof logoManifestSchema>;

/**
 * Checks the manifest's shape and its file rules; returns one message per problem.
 *
 * Postcondition: an empty array means every entry is well formed, a `monogram` entry has no
 * file and no hash, any other entry has both, every file is a normalised repo-relative path (no `..`, `./` or leading `/`), a `permitted` file is under `public/logos/`, a
 * `reference-only` file is under `data/logos/reference/` (never `public/`), and no path repeats.
 * An owner exception names an allowed tool once and has every field and a file under `public/logos/`.
 */
export function validateManifest(raw: unknown): string[] {
  const parsed = logoManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return parsed.error.issues.map((i) => `manifest: ${i.path.join(".") || "(root)"}: ${i.message}`);
  }
  const errors: string[] = [];
  const seen = new Set<string>();
  parsed.data.logos.forEach((entry, i) => {
    const at = `manifest.logos[${i}] (${entry.vendor})`;
    if (entry.status === "monogram") {
      if (entry.file !== null || entry.sha256 !== null) errors.push(`${at}: a monogram entry must not ship a file`);
      return;
    }
    if (entry.file === null) errors.push(`${at}: file is required for status ${entry.status}`);
    if (entry.sha256 === null) errors.push(`${at}: sha256 is required for status ${entry.status}`);
    if (entry.file !== null) {
      // #303: everything in public/ is served, so a mark we may not display stays out of it.
      const dir = entry.status === "permitted" ? LOGOS_DIR : REFERENCE_DIR;
      // #303: a `..`, `./`, `//`, leading `/`, `%2e%2e` or `\` passes the prefix check yet resolves
      // elsewhere. Allowlist each segment (first char cannot be `.`, so `.`/`..`/empty fail); no
      // `node:path`, since the client bundle imports this module (`permittedLogoUrl`).
      if (!entry.file.split("/").every((seg) => LOGO_SEGMENT.test(seg))) {
        errors.push(`${at}: file ${entry.file} is not a normalised repo-relative path`);
      }
      if (!entry.file.startsWith(`${dir}/`)) errors.push(`${at}: ${entry.status} file must be under ${dir}/`);
      if (seen.has(entry.file)) errors.push(`${at}: file ${entry.file} is listed twice`);
      seen.add(entry.file);
    }
  });
  const tools = new Set<string>();
  (parsed.data.owner_exceptions ?? []).forEach(({ tool, file }, i) => {
    const at = `manifest.owner_exceptions[${i}] (${tool})`;
    if (!file.split("/").every((seg) => LOGO_SEGMENT.test(seg))) {
      errors.push(`${at}: file ${file} is not a normalised repo-relative path`);
    }
    if (!file.startsWith(`${LOGOS_DIR}/`)) errors.push(`${at}: file must be under ${LOGOS_DIR}/`);
    if (seen.has(file)) errors.push(`${at}: file ${file} is listed twice`);
    if (tools.has(tool)) errors.push(`${at}: tool is listed twice`);
    seen.add(file);
    tools.add(tool);
  });
  return errors;
}

/** The public URL (`/logos/<file>`) of a vendor's `permitted` file, or null when it has none. */
export function permittedLogoUrl(manifest: LogoManifest, vendorSlug: string): string | null {
  const entry = manifest.logos.find((e) => e.vendor === vendorSlug && e.status === "permitted" && e.file);
  return entry?.file ? entry.file.replace(/^public/, "") : null;
}

/** The public URL of the official icon the owner chose to show for this tool, or null (ai-T26). */
export function ownerExceptionUrl(manifest: LogoManifest, toolSlug: string | undefined): string | null {
  const entry = manifest.owner_exceptions?.find((e) => e.tool === toolSlug);
  return entry ? entry.file.replace(/^public/, "") : null;
}

/** True when the manifest records the vendor at all, whatever the status. */
export function hasManifestEntry(manifest: LogoManifest, vendorSlug: string): boolean {
  return manifest.logos.some((e) => e.vendor === vendorSlug);
}
