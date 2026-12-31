import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { generateToolMetadata } from "./metadata";
import type { Locale } from "@/i18n/config";
import { getDictionary } from "@/i18n/get-dictionary";
import { ToolDetailClient } from "./tool-detail-client";
import { LIST_SLUGS, listOfTool } from "@/lib/rankings/lists";
import { canonicalLocale } from "@/lib/seo/alternates";
import { siteOrigin } from "@/lib/site-origin";
import { schemaImagePath } from "@/lib/logos/schema-image";
import { findToolBySlug } from "@/lib/tools/tool-page-request";
import { profileForTool } from "@/lib/semantic/ops/profile";
import { modelVersion } from "@/lib/rankings/model-version";
import { newsForTool } from "@/lib/tools/tool-news";
import { getToolNewsBySlug } from "@/lib/tools/tool-news-data";
import { ToolProfileSections } from "@/components/tools/tool-profile-sections";
import { ToolLinksBlock } from "@/components/tools/tool-links-block";
import { getToolLinksForPage } from "@/lib/tools/tool-links-data";
// #184: the curated non-commercial licence note (owner ruling D88).
import { LicenceNoteBlock } from "@/components/tools/licence-note-block";
import { licenceNoteFor } from "@/lib/tools/licence-notes";
import {
  generateToolSchema,
  generateToolReviewSchema,
  generateBreadcrumbSchema,
  createJsonLdScript,
  type ToolSchemaData,
} from "@/lib/schema";

// Enable ISR: Semi-static tool pages that update occasionally
// Revalidate every 30 minutes - tool details update when rankings change or data is refreshed
export const revalidate = 1800; // 30 minutes
// #368: without static params the route was dynamic and never cached. Empty: every slug renders
// on first request (dynamicParams stays true) and an unknown slug still 404s.
export function generateStaticParams(): Array<{ lang: string; slug: string }> {
  return [];
}

interface PageProps {
  params: Promise<{ lang: Locale; slug: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { lang, slug } = await params;

  // #156: lib/seo/utils builds canonical, og:url and hreflang from
  // localizedAlternates(), so the page no longer overrides them.
  return generateToolMetadata(slug, lang);
}

export default async function ToolDetailPage({ params }: PageProps): Promise<React.JSX.Element> {
  const { lang, slug } = await params;
  // #193: 404 only for a slug with no catalogue row; a row in any status renders
  // as before, and a failed lookup throws (5xx) instead of becoming a 404 or a 200.
  const tool = await findToolBySlug(slug);
  if (!tool) notFound();

  // #193: the server-rendered profile block. Its ranking read is cached and
  // never rejects, so ranking data trouble shows fallback text, not a 5xx.
  // #193: related news is the same kind of read: cached, shared, never rejects.
  // #183 B-2: the model <-> harness links read is fail-soft too: `null` on failure.
  // #185: the tool's rank, change and alternatives come from its own list's board.
  const toolList = listOfTool((tool as Record<string, unknown>)["kind"], (tool as Record<string, unknown>)["modality"]);
  const [dict, profile, newsBySlug, toolLinks] = await Promise.all([
    getDictionary(lang as Locale),
    profileForTool(tool, toolList),
    getToolNewsBySlug(),
    getToolLinksForPage(tool.slug),
  ]);
  const news = newsBySlug ? newsForTool(newsBySlug, tool.slug) : null;

  // Fetch tool data for schema markup
  let toolSchemaData: ToolSchemaData | null = null;
  let toolReviewSchema = null;
  let breadcrumbSchema = null;

  try {
    // #153: the shared production-origin rule.
    const baseUrl = siteOrigin();

    // Parse JSON info if available
    const jsonInfo = tool.json_info ? (typeof tool.json_info === 'string' ? JSON.parse(tool.json_info) : tool.json_info) : {};

    // #606: the stored logo_url can name a missing file; name only a recorded one, else no image.
    const imagePath = schemaImagePath(tool.slug, typeof tool.logo_url === 'string' ? tool.logo_url : undefined);

    // Prepare tool schema data
    toolSchemaData = {
      name: tool.name,
      description: jsonInfo?.product?.tagline || jsonInfo?.product?.description || `${tool.name} - AI-powered coding tool`,
      category: tool.category || "Developer Tools",
      company: typeof jsonInfo?.company?.name === 'string' ? jsonInfo.company.name : undefined,
      website: typeof jsonInfo?.links?.website === 'string' ? jsonInfo.links.website : (typeof jsonInfo?.website === 'string' ? jsonInfo.website : undefined),
      pricing: typeof jsonInfo?.business?.pricing_model === 'string' ? jsonInfo.business.pricing_model : undefined,
      logo: imagePath ? `${baseUrl}${imagePath}` : undefined,
      github: typeof jsonInfo?.links?.github === 'string' ? jsonInfo.links.github : undefined,
      // #280: rank and score come from the tool's own list board (the profile block's
      // standing), never the stored `current_rank`/`current_score`, which predate the
      // per-list boards. An unranked tool or a failed read asserts no rank. No
      // `ratingCount`: the schema's default is the site's one rating, not an invented 100.
      ...(profile.standing.kind === "ranked" && toolList
        ? {
            rank: profile.standing.rank,
            score: profile.standing.score,
            rankingList: LIST_SLUGS[toolList].replace(/-/g, " "),
          }
        : {}),
    };

    // Generate schemas only if toolSchemaData is valid
    if (toolSchemaData) {
      toolReviewSchema = generateToolReviewSchema(toolSchemaData, baseUrl);
    }

    breadcrumbSchema = generateBreadcrumbSchema(
      [
        { name: "Home", url: "/" },
        // #156: an unknown segment renders English; name the /en URLs.
        { name: "Tools", url: `/${canonicalLocale(lang)}/tools` },
        { name: tool.name, url: `/${canonicalLocale(lang)}/tools/${slug}` },
      ],
      baseUrl
    );

    // Add tool schema to head via script tag
    if (typeof document !== 'undefined') {
      // This runs on client-side only, but we want server-side for SEO
      // So we'll return the scripts in the JSX below
    }
  } catch (error) {
    console.error("Error generating tool schema:", error);
  }

  return (
    <>
      {toolSchemaData && (
        <>
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: createJsonLdScript(generateToolSchema(toolSchemaData)),
            }}
          />
          {toolReviewSchema && (
            <script
              type="application/ld+json"
              dangerouslySetInnerHTML={{
                __html: createJsonLdScript(toolReviewSchema),
              }}
            />
          )}
          {breadcrumbSchema && (
            <script
              type="application/ld+json"
              dangerouslySetInnerHTML={{
                __html: createJsonLdScript(breadcrumbSchema),
              }}
            />
          )}
        </>
      )}
      <ToolDetailClient
        slug={slug}
        lang={lang as Locale}
        dict={dict}
        // #329: a model's tool page shows the same version as its ranking card.
        version={modelVersion(tool)}
        profile={
          <>
            {/* #184: D88 non-commercial licence note; renders nothing for an unlisted slug. */}
            <LicenceNoteBlock
              name={tool.name}
              note={licenceNoteFor(tool.slug)}
              labels={dict.tools.detail.licenceNote}
            />
            <ToolProfileSections name={tool.name} lang={canonicalLocale(lang)} profile={profile} news={news} />
            {toolLinks && (
              <ToolLinksBlock
                lang={canonicalLocale(lang)}
                direction={toolLinks.direction}
                links={toolLinks.links}
                labels={dict.tools.detail.links}
              />
            )}
          </>
        }
      />
    </>
  );
}
