import { MastheadLines } from "@/components/ui/aipr-brand";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import Script from "next/script";
import { Suspense } from "react";
import RankingsGrid from "@/components/ranking/rankings-grid";
import { FAQSection, QuickAnswerBox } from "@/components/seo";
import { generalFAQsFor } from "@/data/seo-content";
import type { Locale } from "@/i18n/config";
import { getDictionary } from "@/i18n/get-dictionary";
import { generateRankingOGImageUrl } from "@/lib/og-utils";
import { type HarnessCategory, rowsInCategory } from "@/lib/rankings/harness-category";
import { loadListBoard } from "@/lib/rankings/list-board";
import {
  DEFAULT_RANKING_LIST,
  INDEX_MIN_ENTRIES,
  listFromSlug,
  listHasMetricsPendingNote,
  listHasProvisionalNote,
  type RankingList,
  type RankingListMeta,
  rankingListPath,
} from "@/lib/rankings/lists";
import { isRankingListVisible, visibleRankingLists } from "@/lib/rankings/model-page-visibility";
import { rankingMethodAnswer } from "@/lib/rankings/method-answer";
import { createJsonLdScript, generateBreadcrumbSchema, generateRankingFAQSchema } from "@/lib/schema";
import { canonicalLocale, localizedAlternates } from "@/lib/seo/alternates";
import { siteOrigin } from "@/lib/site-origin";

/**
 * One list's ranking page: metadata and body (#186).
 *
 * Why: each list (coding harnesses, models, productivity tools) has its own page,
 *   built the same way. `/rankings` and `/rankings/coding-harnesses` show the harness
 *   board (D51); `/rankings/models` and `/rankings/productivity-tools` the others.
 * What: `rankingListMetadata()` builds the title, description, Open Graph image and
 *   the localized canonical and hreflang for the list's canonical path
 *   (`rankingListPath()`), and adds `robots: noindex` when the board's `list_meta` reports the
 *   list not indexable: below 10 entries (D53), or the models list with fewer than 10 active
 *   rows carrying metrics (#329, D63; it then also shows the metrics-pending note). A missing metric count
 *   is noindex as well, on every list including `/rankings`: a thin list must never
 *   render indexable. #368: a thrown read fails the render, so ISR keeps the last good page. `RankingListPage`
 *   renders the list navigation (D6e: without the models link while it is hidden), the D54 provisional note for productivity, the
 *   D53 short-list note, and the grid seeded with the list's rows.
 *   #368: both read the board through `loadListBoard()` (the database, as
 *   `/api/rankings` does), so the page is ISR with no self-fetch.
 *   #195: `RankingListPage` with `openWeightOnly` renders the open-weight models board
 *   (`/rankings/models?open=1`); with no open-weight row it shows `lists.openWeightEmpty`
 *   and no grid, since an empty grid fetches the full board on the client.
 *   #561: it also shows `lists.openWeightUnscoredNote`: open-weight models with no Vals
 *   Terminal-Bench 4.0 score are not on the board (D59).
 *   #196: with `category` it renders only the board's rows of that category, ranks kept
 *   (`/rankings/coding-harnesses?category=`); with none it shows `lists.categoryEmpty`
 *   and no grid, for the same reason. The metadata is the unfiltered board's.
 * Test: `tests/unit/ranking-list-pages-186.test.tsx`,
 *   `tests/unit/seo-canonical-origin.test.ts` (the `/rankings` page),
 *   `tests/unit/rankings-open-weight-195.test.ts`, `tests/unit/rankings-category-196.test.ts`.
 */

/**
 * The list for `slug`, or a 404 for an unknown slug or a hidden models page (D6e).
 * #195: moved here from `[list]/page.tsx` so the open-weight route shares it (a page
 * file may export only Next's page fields).
 */
export async function shownRankingList(slug: string): Promise<RankingList> {
  const list = listFromSlug(slug);
  if (!list) notFound();
  // D6e: hide model page until model metrics land; a thrown read fails the render (ISR keeps the last good page), see #369
  if (list === "model") await loadListBoard(list);
  if (!(await isRankingListVisible(list))) notFound();
  return list;
}

/** #329: the board's count of active rows with metrics; 0 (fail closed) when absent or malformed. */
function metricRowsOf(meta: RankingListMeta | null): number {
  const n = meta?.metric_row_count;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : 0;
}

const LIST_SEO: Record<RankingList, { heading: string; ogTitle: string; fallbackDescription: string; keywords: string[] }> = {
  harness: {
    heading: "AI Tool Rankings",
    ogTitle: "AI Tool Rankings",
    fallbackDescription:
      "Comprehensive rankings and analysis of leading AI coding tools. Compare performance, features, and adoption metrics.",
    keywords: ["AI tool rankings", "AI assistant comparison", "developer tools", "coding AI", "AI benchmarks"],
  },
  model: {
    heading: "AI Model Rankings",
    ogTitle: "AI Model Rankings",
    fallbackDescription: "Rankings of AI models, compared on capability, adoption and momentum.",
    keywords: ["AI model rankings", "LLM comparison", "AI models", "AI benchmarks"],
  },
  productivity: {
    heading: "AI Productivity Tool Rankings",
    ogTitle: "AI Productivity Tool Rankings",
    fallbackDescription: "Rankings of AI productivity tools, compared on capability, adoption and momentum.",
    keywords: ["AI productivity tools", "AI productivity rankings", "AI assistants"],
  },
};

/** The metadata of one list's page (#186). */
export async function rankingListMetadata(lang: string, list: RankingList): Promise<Metadata> {
  // #368: the board comes from the database, not a self-fetch; SEO URLs come from localizedAlternates().
  const { rankings, meta } = await loadListBoard(list);
  const seo = LIST_SEO[list];

  const topTools = rankings.slice(0, 3).map((tool) => tool.name ?? tool.tool?.name ?? "").filter(Boolean);
  const totalTools = rankings.length;
  let period = "";
  if (rankings[0]?.updated_at) {
    period = new Date(rankings[0].updated_at).toLocaleDateString("en-US", { year: "numeric", month: "long" });
  }

  const ogImageUrl = generateRankingOGImageUrl({
    title: seo.ogTitle,
    period: period || undefined,
    topTools: topTools.length > 0 ? topTools : undefined,
    totalTools: totalTools > 0 ? totalTools : undefined,
  });

  const title = period ? `${seo.heading} - ${period}` : `${seo.heading} - Latest Rankings`;
  const description =
    totalTools > 0
      ? `Latest rankings of ${totalTools} AI tools. See how ${topTools.slice(0, 2).join(", ")} and other leading AI assistants compare.`
      : seo.fallbackDescription;

  // #156: one builder for canonical and og:url, so they cannot disagree.
  // #186: the list's canonical path; /rankings/coding-harnesses canonicalises to /rankings (D51).
  const alternates = localizedAlternates(lang, rankingListPath(list));
  return {
    title,
    description,
    keywords: [...seo.keywords, ...topTools].join(", "),
    openGraph: {
      title,
      description,
      type: "website",
      locale: canonicalLocale(lang), // #156: never an unknown segment
      url: alternates.canonical, // #156: always the canonical
      siteName: "AI Power Rankings",
      images: [{ url: ogImageUrl, width: 1200, height: 630, alt: seo.ogTitle }],
    },
    twitter: {
      card: "summary_large_image",
      site: "@aipowerrankings",
      creator: "@aipowerrankings",
      title,
      description,
      images: [ogImageUrl],
    },
    // #155: the helper also keeps the RSS link that replacing the layout's alternates drops.
    // #156: each locale is its own canonical; hreflang lists every locale plus x-default.
    alternates,
    // #186: D53 — a list below 10 entries is noindex; no current snapshot counts 0.
    // #368: a thrown read never reaches here; it fails the render.
    // #329: D63 — a metric-gated list (models) is indexed only when the API also reports 10+
    // active rows with metrics; a missing count fails closed, whatever `indexable` says.
    ...(meta?.indexable === true && !listHasMetricsPendingNote(list, metricRowsOf(meta))
      ? {}
      : { robots: { index: false, follow: true } }),
  };
}

/** One list's ranking page body (#186). */
export async function RankingListPage({
  lang,
  list,
  openWeightOnly = false,
  category = null,
}: {
  lang: string;
  list: RankingList;
  openWeightOnly?: boolean;
  /** #196: a known harness category filters the board to its rows; null is the unfiltered board. */
  category?: HarnessCategory | null;
}): Promise<React.JSX.Element> {
  const dict = await getDictionary(lang as Locale);
  // #368: read directly, replacing the /api/rankings self-fetch.
  const [{ rankings: boardRows, meta, header }, navLists] = await Promise.all([
    // #195: the open-weight board for `?open=1`; the unfiltered page reads as before.
    openWeightOnly ? loadListBoard(list, true) : loadListBoard(list),
    // D6e: hide model page until model metrics land
    visibleRankingLists(),
  ]);
  // #196: a category view keeps the board's rows of that category, with their board ranks.
  const initialRankings = category ? rowsInCategory(boardRows, category) : boardRows;
  const listText = dict.rankings.lists;
  const locale = canonicalLocale(lang);

  // Generate structured data
  // #153: JSON-LD names the production origin, never the VERCEL_URL host.
  const structuredDataBaseUrl = siteOrigin();
  // D6e: the answer text, its JSON-LD and the FAQ follow the same gate as the links.
  const modelsVisible = navLists.includes("model");
  const methodAnswer = rankingMethodAnswer(header.version, modelsVisible);
  const faqSchema = generateRankingFAQSchema(methodAnswer);
  const breadcrumbs = [
    { name: "Home", url: "/" },
    { name: "Rankings", url: "/rankings" },
    ...(list === DEFAULT_RANKING_LIST ? [] : [{ name: listText[list].title, url: rankingListPath(list) }]),
  ];
  const breadcrumbSchema = generateBreadcrumbSchema(breadcrumbs, structuredDataBaseUrl);

  const listNavigation = (
    <>
      {/* #186: one page per list; the navigation names every visible list (D6e). */}
      <nav aria-label={listText.navLabel} className="aipr-tabs" data-ranking-list={list}>
        {navLists.map((item) => (
          <Link
            key={item}
            href={`/${locale}${rankingListPath(item)}`}
            aria-current={item === list ? "page" : undefined}
            className="font-semibold"
          >
            {listText[item].title}
          </Link>
        ))}
      </nav>
      <p className="mb-2 text-sm text-muted-foreground">{listText[list].description}</p>

      {/* #186: D54 — the productivity list ships with provisional weights and says so. */}
      {listHasProvisionalNote(list) && (
        <p role="note" data-note="provisional-weights" className="mb-4 rounded-md border px-4 py-3 text-sm">
          {listText.provisionalNote}
        </p>
      )}
      {/* #186: D53 — a short list's tiers are S/A/B by thirds. */}
      {/* #329: D63 — the models list keeps the note until 10+ active rows carry metrics; an unknown count keeps it. */}
      {listHasMetricsPendingNote(list, metricRowsOf(meta)) && (
        <p role="note" data-note="metrics-pending" className="mb-4 rounded-md border px-4 py-3 text-sm">
          {listText.modelsMetricsPendingNote}
        </p>
      )}
      {/* #561: D59 — open-weight models with no Vals Terminal-Bench 4.0 score stay unscored, so the open-weight list says some are absent. */}
      {openWeightOnly && list === "model" && (
        <p role="note" data-note="open-weight-unscored" className="mb-4 text-sm text-muted-foreground">
          {listText.openWeightUnscoredNote}
        </p>
      )}
      {meta && meta.tier_scheme === "thirds" && (
        <p role="note" data-note="short-list" className="mb-4 text-sm text-muted-foreground">
          {listText.smallListNote.replace("{min}", String(INDEX_MIN_ENTRIES))}
        </p>
      )}

    </>
  );

  return (
    <>
      <Script
        id="faq-schema"
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: Safe JSON-LD structured data
        dangerouslySetInnerHTML={{
          __html: createJsonLdScript(faqSchema),
        }}
      />
      <Script
        id="breadcrumb-schema"
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: Safe JSON-LD structured data
        dangerouslySetInnerHTML={{
          __html: createJsonLdScript(breadcrumbSchema),
        }}
      />

      <main className="px-3 md:px-6 py-8 max-w-7xl mx-auto">
        <div className="relative">
          <MastheadLines />
          <h1 className="aipr-title">{lang === "en" ? "AI Power Rankings" : dict.common.appName}</h1>
        </div>
        {initialRankings.length === 0 && (category || openWeightOnly) ? listNavigation : null}
        {/* #195: an empty open-weight board says so; an empty grid would fetch the full board client-side. */}
        {openWeightOnly && initialRankings.length === 0 ? (
          <p data-note="open-weight-empty" className="text-muted-foreground">
            {listText.openWeightEmpty}
          </p>
        ) : category && initialRankings.length === 0 ? (
          // #196: an empty category says so; an empty grid would fetch the full board client-side.
          <p data-note="category-empty" className="text-muted-foreground">
            {listText.categoryEmpty}
          </p>
        ) : (
        <Suspense
          fallback={
            <div className="flex items-center justify-center h-64">
              <p className="text-muted-foreground">{dict.common.loading}</p>
            </div>
          }
        >
          <RankingsGrid
            lang={lang as Locale}
            dict={dict}
            initialRankings={initialRankings as Parameters<typeof RankingsGrid>[0]["initialRankings"]}
            list={list}
            header={header}
            modelsListed={modelsVisible}
          >
            {listNavigation}
          </RankingsGrid>
        </Suspense>
        )}

        {/* SEO-Optimized Content Sections */}
        <aside className="mt-12 space-y-8" aria-label="Additional information">
          {/* Quick Answer about rankings */}
          {/* #280: the v8 per-list answer, naming only the version this board was published with. */}
          <QuickAnswerBox question={methodAnswer.question} answer={methodAnswer.html} type="definition" />

          {/* FAQ Section */}
          <FAQSection
            title="AI Tool Rankings FAQ"
            faqs={generalFAQsFor(modelsVisible)}
            defaultOpen={["what-are-ai-tool-rankings", "how-are-rankings-calculated"]}
          />
        </aside>
      </main>
    </>
  );
}
