import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * #191: no internal link on the footer or the best-of hub points at a 308 source.
 *
 * Why: a link to a moved URL costs every visitor and crawler a redirect hop.
 *   The footer's 9 category links and the hub's 8 links point at the harness
 *   ranking in the page locale (#196 released the best-of rows), not at the
 *   best-of sources, so this test fails if a link returns to a 308 source.
 * What: renders the footer and the `best-ai-coding-tools` hub for every locale
 *   and checks each `href` against `resolveTableRedirect`.
 * Test: `npx vitest run tests/unit/url-table-links-191.test.tsx`.
 */

const { lang } = vi.hoisted(() => ({ lang: { value: "en" } }));
// #194: the footer builds its nav columns from the dictionary.
vi.mock("../../i18n/client", async () => {
  const en = (await import("../../i18n/dictionaries/en.json")).default;
  return { useI18n: () => ({ dict: en, lang: lang.value }) };
});

import BestAICodingToolsPage from "../../app/[lang]/best-ai-coding-tools/page";
import { Footer } from "../../components/layout/footer";
import { locales } from "../../i18n/config";
import { resolveTableRedirect } from "../../lib/seo/url-table";

function internalHrefs(html: string): string[] {
  return [...html.matchAll(/href="(\/[^"]*)"/g)].map((m) => (m[1] ?? "").split("?")[0] ?? "");
}

describe("internal links never point at a #191 308 source", () => {
  it.each([...locales])("footer and hub links in %s", async (locale) => {
    lang.value = locale;
    const footer = internalHrefs(renderToStaticMarkup(<Footer />));
    const hub = internalHrefs(
      renderToStaticMarkup(await BestAICodingToolsPage({ params: Promise.resolve({ lang: locale }) }))
    );
    expect(footer).toContain(`/${locale}/contact/default`);
    expect(footer.filter((href) => href.includes("/rankings/coding-harnesses"))).toHaveLength(9);
    expect(hub.filter((href) => href.includes("/rankings/coding-harnesses"))).toHaveLength(8);
    for (const href of [...footer, ...hub]) {
      expect(resolveTableRedirect(href), href).toBeNull();
    }
  });
});
