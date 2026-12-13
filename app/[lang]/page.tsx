import { ArrowRight, ArrowUp, Star } from "lucide-react";
import type { Metadata } from "next";
import NextDynamic from "next/dynamic";
import Link from "next/link";
import { SignupUpdatesButton } from "@/components/auth/signup-updates-button";
import { HomeInsightSlot } from "@/components/insights/home-insight-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { LazySection } from "@/components/ui/lazy-section";
import { ResponsiveCrownIcon } from "@/components/ui/crown-icon-server";
import { RankingsTableSkeleton } from "@/components/ui/skeleton";
import type { Locale } from "@/i18n/config";
import { getDictionary } from "@/i18n/get-dictionary";
import { getAllKeywords } from "@/lib/metadata/static-keywords";
import { canonicalLocale, localizedAlternates } from "@/lib/seo/alternates";
import { siteOrigin } from "@/lib/site-origin";
import { rootTitled } from "../root-document";
import { STATIC_CATEGORIES } from "@/lib/data/static-categories";
import { loadCurrentRankingsCached } from "@/lib/rankings/cached-current-rankings";
import type { CurrentRankingRow } from "@/lib/rankings/current-rankings";

// Source homepage category counts from generated data so they never drift.
const categoryCount = (id: string): number =>
  STATIC_CATEGORIES.find((c) => c.id === id)?.count ?? 0;


interface PageProps {
  params: Promise<{ lang: string }>;
}

// Dynamic import for T-031 performance optimization
// Phase 2 FCP: Dynamic imports are prefetched via layout.tsx for faster loading
// Note: ssr: false not supported in Server Components - these components handle client-only logic internally
const ClientRankings = NextDynamic(() => import("./client-rankings-optimized"), {
  loading: () => <RankingsTableSkeleton />,
});

// Dynamic import for T-033 What's New modal
// Phase 2 FCP: Prefetched in layout.tsx for faster loading
// Note: Already optimized with dynamic import, ssr:false not applicable in Server Components
const WhatsNewModalClient = NextDynamic(() => import("@/components/ui/whats-new-modal-client"), {
  loading: () => null, // No loading state needed for modal
});

// Enable ISR with 5-minute revalidation for optimal performance
// See #192: each revalidation re-reads the current rankings snapshot
// With static categories, layout is now static and ISR works automatically
export const revalidate = 300; // Revalidate every 5 minutes
// #368: without static params the route was dynamic and never cached. Empty, so each locale
// renders on first request: at build getDb() is null and the cached page would be empty.
export function generateStaticParams(): Array<{ lang: string }> {
  return [];
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  try {
    console.log("[Metadata] Starting metadata generation");
    const resolvedParams = await params;
    const lang = (resolvedParams?.lang || "en") as Locale;
    console.log("[Metadata] Language resolved:", lang);

    const dict = await getDictionary(lang as Locale);
    console.log("[Metadata] Dictionary loaded successfully");

    // #153: the production origin, never the per-deployment VERCEL_URL host.
    const baseUrl = siteOrigin();

    // Use pre-generated static keywords (no API fetch needed)
    // This eliminates 300-3000ms metadata generation delay
    const baseKeywords = dict.seo?.keywords || "";
    const allKeywords = getAllKeywords(baseKeywords);

    console.log("[Metadata] Using static keywords (no API fetch required)");

    // #156: one builder for canonical and og:url, so they cannot disagree.
    const alternates = localizedAlternates(lang, "");
    const metadata = {
      // #443: the old root layout's template suffixed this title; [lang] is the root layout now, so apply it here.
      title: rootTitled(dict.seo?.title || "AI Power Rankings"),
      description:
        dict.seo?.description || "Comprehensive rankings of AI coding tools and assistants",
      keywords: allKeywords,
      openGraph: {
        title: dict.seo?.title || "AI Power Rankings",
        description:
          dict.seo?.description || "Comprehensive rankings of AI coding tools and assistants",
        type: "website",
        locale: canonicalLocale(lang), // #156: never an unknown segment
        url: alternates.canonical, // #156: always the canonical
        siteName: dict.common?.appName || "AI Power Rankings",
        images: [
          {
            url: `${baseUrl}/og-image.png`,
            width: 1200,
            height: 630,
            alt: dict.common?.appName || "AI Power Rankings",
          },
        ],
      },
      twitter: {
        card: "summary_large_image",
        title: dict.seo?.title || "AI Power Rankings",
        description:
          dict.seo?.description || "Comprehensive rankings of AI coding tools and assistants",
        images: [`${baseUrl}/og-image.png`],
      },
      // #155: the helper also keeps the RSS link that replacing the layout's alternates drops.
      // #156: each locale is its own canonical; hreflang lists every locale plus x-default.
      alternates,
    };

    console.log("[Metadata] Successfully generated metadata (static keywords)");
    return metadata;
  } catch (error) {
    console.error("[Metadata] Critical error generating metadata:", error);
    console.error("[Metadata] Error details:", {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : "No stack",
    });

    // Return minimal fallback metadata
    return {
      // #443: as above, the old root template's suffix.
      title: rootTitled("AI Power Rankings"),
      description: "Comprehensive rankings of AI coding tools and assistants",
      keywords: "AI tools, coding assistant, artificial intelligence, rankings",
    };
  }
}

/**
 * The home page's rankings and snapshot date (#192).
 *
 * Why: the page showed a hardcoded top 3 with no rank changes, so the movers
 * strip was always empty and the list went stale.
 * What: reads the current snapshot through `loadCurrentRankings`, the function
 * `/api/rankings` uses, and returns its rows with the snapshot's
 * `published_at` (else `created_at`) as an ISO string. When no snapshot is
 * current, logs a warning and returns no rows, so the page renders its empty
 * state. #368: a thrown read propagates and fails the render, so ISR keeps the
 * last good page. #524: the read is `loadCurrentRankingsCached` (shared data cache).
 * Test: `tests/unit/home-live-rankings-192.test.tsx`, `tests/unit/isr-read-errors-368.test.tsx`.
 */
async function readHomeRankings(): Promise<{ rankings: CurrentRankingRow[]; snapshotDate?: string }> {
  // #368: a thrown read propagates (ISR keeps the last good page); only "no snapshot" is empty.
  // #524: through the shared `rankings`-tagged data cache; an empty or failed read is not stored.
  const current = await loadCurrentRankingsCached();
  if (!current) {
    console.warn("[Page] Home: No current rankings snapshot; rendering the empty state");
    return { rankings: [] };
  }
  const { snapshot, rankings } = current;
  return { rankings, snapshotDate: (snapshot.published_at ?? snapshot.created_at).toISOString() };
}

export default async function Home({ params }: PageProps): Promise<React.JSX.Element> {
  // #368: read before the render's catch-all below, so a failed read fails the render and
  // ISR keeps serving the last good page instead of caching an error or empty page.
  const { rankings: serverRankings, snapshotDate } = await readHomeRankings();
  try {
    console.log("[Page] Home: Starting page render");
    console.log("[Page] Home: Environment:", {
      NODE_ENV: process.env["NODE_ENV"],
      VERCEL_ENV: process.env["VERCEL_ENV"],
      HAS_BASE_URL: !!process.env["NEXT_PUBLIC_BASE_URL"],
      HAS_VERCEL_URL: !!process.env["VERCEL_URL"],
    });

    // Resolve params with better error handling
    let resolvedParams: { lang: Locale };
    try {
      const rawParams = await params;
      resolvedParams = { lang: rawParams.lang as Locale };
      console.log("[Page] Home: Resolved params:", resolvedParams);
    } catch (paramsError) {
      console.error("[Page] Home: Error resolving params:", paramsError);
      resolvedParams = { lang: "en" as Locale };
    }

    const lang = (resolvedParams?.lang || "en") as Locale;
    console.log("[Page] Home: Language:", lang);

    // Load dictionary with enhanced error handling
    let dict: Awaited<ReturnType<typeof getDictionary>>;
    try {
      dict = await getDictionary(lang as Locale);
      console.log("[Page] Home: Dictionary loaded:", !!dict);
    } catch (dictError) {
      console.error("[Page] Home: Error loading dictionary:", dictError);
      // Fall back to English dictionary as emergency fallback
      try {
        dict = await getDictionary("en");
      } catch (fallbackError) {
        console.error("[Page] Home: Even English fallback failed:", fallbackError);
        // If even English fails, throw to show error boundary
        throw fallbackError;
      }
    }

    // #153: JSON-LD names the production origin, never the VERCEL_URL host.
    const baseUrl = siteOrigin();

    // See #192: `serverRankings` is the current published snapshot, read above as /api/rankings reads it.

    // Create structured data for SEO
    let structuredData = null;
    try {
      structuredData = {
        "@context": "https://schema.org",
        "@type": "WebSite",
        name: dict.common?.appName || "AI Power Rankings",
        description:
          dict.seo?.description ||
          dict.home?.methodology?.algorithmDescription ||
          "AI tool rankings",
        // #156: an unknown segment renders English; name the /en URLs.
        url: `${baseUrl}/${canonicalLocale(lang)}`,
        // #233: no site-search potentialAction; its target URL would put the term in page_location.
      };
    } catch (error) {
      console.error("[Page] Home: Error creating structured data:", error);
      structuredData = null;
    }

    console.log("[Page] Home: Preparing to render components");

    return (
      <>
        {structuredData && (
          <script
            type="application/ld+json"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: Safe JSON-LD structured data
            dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
          />
        )}
        {/* T-033 What's New Modal */}
        <WhatsNewModalClient />
        <main className="min-h-screen">
        {/* #198: the "This week" card follows the hero only while INSIGHTS_PREVIEW is on; off, the slot renders the hero alone */}
        <HomeInsightSlot lang={lang}>
        {/* Hero Section */}
        <section className="relative overflow-hidden">
          {/* Background gradient */}
          <div className="absolute inset-0 bg-gradient-to-br from-primary/5 via-secondary/5 to-accent/5" />

          <div className="relative px-3 md:px-6 py-12 mx-auto max-w-7xl">
            <div className="text-center mb-12">
              <Badge className="mb-4 bg-primary/10 text-primary border-primary/20">
                <Star className="h-3 w-3 mr-1" />
                {dict.home.hero.badge}
              </Badge>
              <h1 className="text-4xl md:text-6xl font-bold text-foreground mb-4 flex items-center justify-center gap-3">
                <ResponsiveCrownIcon priority={true} />
                <span>
                  {dict.common.appName.split(" ")[0]}{" "}
                  <span className="text-gradient">
                    {dict.common.appName.split(" ").slice(1).join(" ")}
                  </span>
                </span>
              </h1>
              <p className="text-xl text-muted-foreground max-w-3xl mx-auto mb-8">
                {dict.home.hero.description}
              </p>
              <div className="flex flex-col sm:flex-row gap-4 justify-center items-center">
                <Button
                  size="lg"
                  className="gradient-primary text-ds-text-on-fill hover:opacity-90 transition-opacity px-8 py-3 w-full sm:w-auto min-w-[200px]"
                  asChild
                >
                  <Link href={`/${lang}/rankings`}>
                    {dict.home.hero.exploreButton}
                    <ArrowRight className="ml-2 h-4 w-4" />
                  </Link>
                </Button>
                <Button
                  variant="outline"
                  size="lg"
                  className="border-2 w-full sm:w-auto min-w-[200px]"
                  asChild
                >
                  <Link href={`/${lang}/rankings?sort=trending`}>
                    {dict.home.hero.trendingButton}
                    <ArrowUp className="ml-2 h-4 w-4" />
                  </Link>
                </Button>
              </div>

              {/* Secondary CTA for newsletter signup */}
              <div className="mt-6">
                <p className="text-sm text-muted-foreground mb-3">
                  Get weekly updates on the latest AI tool rankings
                </p>
                <SignupUpdatesButton className="text-primary hover:text-primary/80" />
              </div>
            </div>

            {/* Top 3 Tools and all dynamic content with server fallback */}
            <ClientRankings
              loadingText={dict.common.loading}
              lang={lang as Locale}
              initialRankings={serverRankings}
              moversText={dict.home.movers} // See #192
              moversSnapshotDate={snapshotDate} // See #192: snapshot published_at
            />
          </div>
        </section>
        </HomeInsightSlot>

        {/* Categories Overview - Lazy loaded for better initial performance */}
        <LazySection fallbackHeight="600px">
          <section className="px-3 md:px-6 py-12 bg-muted/30">
            <div className="max-w-7xl mx-auto">
              <h2 className="text-3xl font-bold text-foreground mb-8 text-center">
                {dict.home.categories.title}
              </h2>

            <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-3 md:gap-6">
              <Link href={`/${lang}/rankings?category=ide-assistant`} className="block h-full">
                <Card className="group hover:shadow-lg transition-all duration-200 cursor-pointer border-border/50 hover:border-primary/20 h-full">
                  <CardHeader className="pb-3">
                    <CardTitle className="text-lg flex items-center justify-between">
                      {dict.categories.ideAssistant}
                      <Badge className="bg-primary/10 text-primary">
                        {categoryCount("ide-assistant")}
                      </Badge>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm text-muted-foreground">
                      {dict.home.categories.ideDescription}
                    </p>
                    <p className="text-sm text-primary mt-3 group-hover:underline">
                      {dict.common.explore} →
                    </p>
                  </CardContent>
                </Card>
              </Link>

              <Link href={`/${lang}/rankings?category=code-editor`} className="block h-full">
                <Card className="group hover:shadow-lg transition-all duration-200 cursor-pointer border-border/50 hover:border-secondary/20 h-full">
                  <CardHeader className="pb-3">
                    <CardTitle className="text-lg flex items-center justify-between">
                      {dict.categories.codeEditor}
                      <Badge className="bg-secondary/10 text-secondary">
                        {categoryCount("code-editor")}
                      </Badge>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm text-muted-foreground">
                      {dict.home.categories.editorDescription}
                    </p>
                    <p className="text-sm text-secondary mt-3 group-hover:underline">
                      {dict.common.explore} →
                    </p>
                  </CardContent>
                </Card>
              </Link>

              <Link href={`/${lang}/rankings?category=app-builder`} className="block h-full">
                <Card className="group hover:shadow-lg transition-all duration-200 cursor-pointer border-border/50 hover:border-accent/20 h-full">
                  <CardHeader className="pb-3">
                    <CardTitle className="text-lg flex items-center justify-between">
                      {dict.categories.appBuilder}
                      <Badge className="bg-accent/10 text-accent">
                        {categoryCount("app-builder")}
                      </Badge>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm text-muted-foreground">
                      {dict.home.categories.builderDescription}
                    </p>
                    <p className="text-sm text-accent mt-3 group-hover:underline">
                      {dict.common.explore} →
                    </p>
                  </CardContent>
                </Card>
              </Link>

              {/* #190 C2: purple --ds-accent-agent; destructive read as an error. */}
              <Link href={`/${lang}/rankings?category=autonomous-agent`} className="block h-full">
                <Card className="group hover:shadow-lg transition-all duration-200 cursor-pointer border-border/50 hover:border-ds-accent-agent/20 h-full">
                  <CardHeader className="pb-3">
                    <CardTitle className="text-lg flex items-center justify-between">
                      {dict.categories.autonomousAgent}
                      <Badge className="bg-ds-accent-agent/10 text-ds-accent-agent">
                        {categoryCount("autonomous-agent")}
                      </Badge>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm text-muted-foreground">
                      {dict.home.categories.agentDescription}
                    </p>
                    <p className="text-sm text-ds-accent-agent mt-3 group-hover:underline">
                      {dict.common.explore} →
                    </p>
                  </CardContent>
                </Card>
              </Link>
            </div>
          </div>
        </section>
        </LazySection>

        {/* Trust Signals for T-042 SEO - Lazy loaded */}
        <LazySection fallbackHeight="500px">
          <section className="px-3 md:px-6 py-12 bg-background">
            <div className="max-w-7xl mx-auto">
            <div className="text-center mb-8">
              <h2 className="text-2xl font-bold text-foreground mb-4">
                Trusted by Developers Worldwide
              </h2>
              <p className="text-muted-foreground max-w-2xl mx-auto">
                Our data-driven methodology and transparent ranking process has earned the trust of
                the developer community
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 md:gap-6 mb-8">
              <Card className="text-center p-4 md:p-6">
                <CardContent className="pt-0">
                  <div className="text-2xl md:text-3xl font-bold text-primary mb-2">50+</div>
                  <div className="text-sm text-muted-foreground">AI Tools Analyzed</div>
                  <div className="text-xs text-muted-foreground mt-1">Updated Monthly</div>
                </CardContent>
              </Card>

              <Card className="text-center p-4 md:p-6">
                <CardContent className="pt-0">
                  <div className="text-2xl md:text-3xl font-bold text-secondary mb-2">8</div>
                  <div className="text-sm text-muted-foreground">Ranking Factors</div>
                  {/* #280: v8 scores each list with its own profile; no fixed version here. */}
                  <div className="text-xs text-muted-foreground mt-1">Weighted per list</div>
                </CardContent>
              </Card>

              <Card className="text-center p-4 md:p-6">
                <CardContent className="pt-0">
                  <div className="text-2xl md:text-3xl font-bold text-accent mb-2">2024</div>
                  <div className="text-sm text-muted-foreground">Est. Founded</div>
                  <div className="text-xs text-muted-foreground mt-1">Independent Analysis</div>
                </CardContent>
              </Card>
            </div>

            <div className="text-center">
              <div className="flex flex-col sm:flex-row items-center justify-center gap-3 sm:gap-4 text-sm text-muted-foreground">
                <div className="flex items-center gap-2">
                  <div className="w-3 h-3 bg-ds-accent-cat-green rounded-full"></div>
                  <span>100% Independent</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-3 h-3 bg-ds-accent-cat-blue rounded-full"></div>
                  <span>Data-Driven</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-3 h-3 bg-ds-accent-cat-purple rounded-full"></div>
                  <span>Transparent Methodology</span>
                </div>
              </div>
            </div>
          </div>
        </section>
        </LazySection>

        {/* Methodology Brief - Lazy loaded */}
        <LazySection fallbackHeight="700px">
          <section id="methodology" className="container mx-auto px-2 md:px-4 py-16">
          <div className="mx-auto max-w-4xl">
            <h2 className="mb-8 text-center text-3xl font-bold">{dict.home.methodology.title}</h2>

            <div className="grid gap-6 md:grid-cols-2">
              <Card className="hover:shadow-lg transition-shadow">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <span className="text-primary">{dict.home.methodology.algorithmTitle}</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="mb-4 text-muted-foreground">
                    {dict.home.methodology.algorithmDescription}
                  </p>
                  <div className="mb-4">
                    <Link
                      href={`/${lang}/methodology`}
                      className="text-primary hover:underline text-sm font-medium"
                    >
                      {dict.common.learnMore} →
                    </Link>
                  </div>
                  <ul className="space-y-2 text-sm">
                    <li>
                      • <strong>{dict.home.methodology.factors.agentic.name}</strong> -{" "}
                      {dict.home.methodology.factors.agentic.description}
                    </li>
                    <li>
                      • <strong>{dict.home.methodology.factors.innovation.name}</strong> -{" "}
                      {dict.home.methodology.factors.innovation.description}
                    </li>
                    <li>
                      • <strong>{dict.home.methodology.factors.performance.name}</strong> -{" "}
                      {dict.home.methodology.factors.performance.description}
                    </li>
                    <li>
                      • <strong>{dict.home.methodology.factors.traction.name}</strong> -{" "}
                      {dict.home.methodology.factors.traction.description}
                    </li>
                  </ul>
                </CardContent>
              </Card>

              <Card className="hover:shadow-lg transition-shadow">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <span className="text-secondary">{dict.home.methodology.modifiersTitle}</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="mb-4 text-muted-foreground">
                    {dict.home.methodology.modifiersDescription}
                  </p>
                  <ul className="space-y-2 text-sm">
                    <li>
                      • <strong>{dict.home.methodology.modifiers.decay.name}</strong> -{" "}
                      {dict.home.methodology.modifiers.decay.description}
                    </li>
                    <li>
                      • <strong>{dict.home.methodology.modifiers.risk.name}</strong> -{" "}
                      {dict.home.methodology.modifiers.risk.description}
                    </li>
                    <li>
                      • <strong>{dict.home.methodology.modifiers.revenue.name}</strong> -{" "}
                      {dict.home.methodology.modifiers.revenue.description}
                    </li>
                    <li>
                      • <strong>{dict.home.methodology.modifiers.validation.name}</strong> -{" "}
                      {dict.home.methodology.modifiers.validation.description}
                    </li>
                  </ul>
                </CardContent>
              </Card>
            </div>

            <div className="mt-8 text-center">
              <Button variant="outline" asChild>
                <Link href={`/${lang}/methodology`}>{dict.home.methodology.readMoreButton}</Link>
              </Button>
            </div>
          </div>
        </section>
        </LazySection>
        </main>
      </>
    );
  } catch (error) {
    console.error("[Page] Home: Critical error rendering page:", error);
    console.error("[Page] Home: Error stack:", error instanceof Error ? error.stack : "No stack");
    console.error("[Page] Home: Error type:", error?.constructor?.name);
    console.error("[Page] Home: Error details:", {
      message: error instanceof Error ? error.message : String(error),
      name: error instanceof Error ? error.name : "Unknown",
    });

    // Return a minimal error page
    return (
      <div className="min-h-screen p-8">
        <h1 className="text-2xl font-bold text-ds-danger-fixed mb-4">Page Rendering Error</h1>
        <p className="text-ds-text-paper-muted mb-2">An error occurred while rendering the home page.</p>
        <details className="mt-4 p-4 bg-ds-surface-paper-sunken rounded">
          <summary className="cursor-pointer font-semibold">Error Details</summary>
          <pre className="mt-2 whitespace-pre-wrap text-sm">
            {error instanceof Error ? error.message : String(error)}
            {"\n\n"}
            Stack: {error instanceof Error ? error.stack : "No stack trace"}
          </pre>
        </details>
        <div className="mt-8">
          <a href="/" className="text-ds-accent-fixed hover:underline">
            Try refreshing the page
          </a>
        </div>
      </div>
    );
  }
}
