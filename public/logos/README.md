# Vendor logos

Vendor marks live here, one file per mark, and only when `data/logos/manifest.json` records
the source, the terms and the SHA-256 of the file. A vendor whose terms forbid the mark has
a `monogram` entry and no file. A `reference-only` file lives in `data/logos/reference/`, never
under `public/`, because everything in `public/` is served. `npm run lint:logos` fails on a file
with no entry, a missing file, a hash mismatch, an empty provenance field, a `monogram` entry that
ships a file, or a `reference-only` file under `public/`.

## Owner exception: Cursor and Claude Code

Two official icons are shown by owner decision of 27 December 2026, not under a vendor grant. They are
recorded under `owner_exceptions` in the manifest, never as `permitted`. No other tool is covered.

| Tool | File | Source | Terms | Fetched | SHA-256 |
| --- | --- | --- | --- | --- | --- |
| `cursor` | `cursor.png` | https://cursor.com/brand | https://cursor.com/brand | 2026-12-26 | `3a76e431d6b2ea68fafbf613c1b0d04264cb0ef1034d7197f82421d8ad388b86` |
| `claude-code` | `claude-code.png` | https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code | https://www.anthropic.com/legal/trademark-guidelines | 2026-12-26 | `e8dba9ae740e482533638ba1f4a45f6dc79cf0695428977f085d210781ae094b` |

The files are unaltered. The lint fails on a changed hash, a missing field, or any other tool. To take
one down, delete its `owner_exceptions` entry and its file, and its row here; the tool returns to its
previous icon with no code change.

The legacy `public/tool-icons/` PNGs are not covered by this directory or its lint (see D82).
