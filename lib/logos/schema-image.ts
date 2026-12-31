/**
 * The image a tool page's structured data (JSON-LD) may name.
 *
 * Why: the page copied the stored `/tools/<slug>.png` into `image`, and no such file is served
 *   (#606). A search engine sees only that URL, so it must not depend on the client-side
 *   initials fallback in `ToolIcon`.
 * What: the public path of the manifest file the page's `ToolIcon` shows: the tool's owner
 *   exception (only where a logo is stored, as in `ToolIcon`), else its vendor's `permitted`
 *   mark, else undefined. The stored path itself is never returned: it is unverified, and the
 *   legacy `public/tool-icons/` files have no recorded usage terms. `lint:logos` guarantees
 *   that every manifest file exists.
 * Test: `tests/unit/tool-schema-image-606.test.tsx`
 */
import logoManifestJson from "@/data/logos/manifest.json";
import { logoManifestSchema, ownerExceptionUrl, permittedLogoUrl } from "./manifest";
import { vendorForTool } from "./vendor-map";

const manifest = logoManifestSchema.parse(logoManifestJson);

export function schemaImagePath(slug: string, storedLogo: string | null | undefined): string | undefined {
  const official = storedLogo ? ownerExceptionUrl(manifest, slug) : null;
  const vendor = vendorForTool(slug);
  return official ?? (vendor ? permittedLogoUrl(manifest, vendor.vendor) : null) ?? undefined;
}
