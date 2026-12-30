/**
 * Maps a stored tool-logo path to the path that is served.
 *
 * Why: the database stores `/tools/<slug>.png`, but the files are in `public/tool-icons/`. The
 *   rankings rewrote the path and the tool page did not (#592). For Cursor and Claude Code
 *   `ToolIcon` shows the owner-exception file first; this path is what they return to without it.
 * What: a path starting with `/tools/` moves to `/tool-icons/`; any other value is returned
 *   unchanged, and an empty or missing one is null. It does not check that the file exists:
 *   `ToolIcon` falls back to initials when the image fails to load. No imports, so client
 *   components can use it.
 * Test: `tests/unit/tool-icon-path-592.test.ts`, `tests/unit/tool-detail-icon-592.test.tsx`
 */
export function toolIconPath(stored: string | null | undefined): string | null {
  if (!stored) return null;
  return stored.startsWith("/tools/") ? stored.replace("/tools/", "/tool-icons/") : stored;
}

/**
 * #592: the only tools whose detail page takes the rankings path. Other tools' files are mostly
 * vendor marks whose usage terms are not recorded yet, so their pages keep showing initials.
 */
const DETAIL_ICON_SLUGS: ReadonlySet<string> = new Set(["cursor", "claude-code"]);

/** The detail page's icon path: `toolIconPath` for the tools above, else the stored value unchanged. */
export function detailIconPath(slug: string, stored: string | null | undefined): string | null | undefined {
  return DETAIL_ICON_SLUGS.has(slug) ? toolIconPath(stored) : stored;
}
