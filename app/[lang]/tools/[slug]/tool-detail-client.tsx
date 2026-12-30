"use client";

import Link from "next/link";
import { type ReactNode, useEffect, useState } from "react";
import { ToolDetailTabs } from "@/components/tools/tool-detail-tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusIndicator } from "@/components/ui/status-indicator";
import { ToolIcon } from "@/components/ui/tool-icon";
import type { Dictionary } from "@/i18n/get-dictionary";
import { linkDomain, trackEvent } from "@/lib/analytics/track";
import { detailIconPath } from "@/lib/tools/tool-icon-path";

interface ToolInfo {
  links?: {
    website?: string;
    github?: string;
  };
  product?: {
    description?: string;
    tagline?: string;
  };
  business?: {
    pricing_details?: Record<string, unknown>;
  };
  metrics?: Record<string, number | string>;
  company?: {
    name?: string;
  };
  website?: string;
}

interface ToolDetailData {
  tool: Tool;
  ranking?: {
    rank: number;
    previousRank?: number;
    rankChange?: number;
    scores: {
      overall: number;
      agentic_capability: number;
      innovation: number;
      technical_performance: number;
      developer_adoption: number;
      market_traction: number;
      business_sentiment: number;
      development_velocity: number;
      platform_resilience: number;
    };
  };
  metrics?: {
    users?: number;
    monthly_arr?: number;
    swe_bench_score?: number;
    github_stars?: number;
    valuation?: number;
    funding?: number;
    employees?: number;
  };
  metricHistory?: Array<{
    metric_date: string;
    source_name: string;
    source_url: string;
    metrics: Record<
      string,
      { value: number; evidence?: string; confidence?: "high" | "medium" | "low" }
    >;
    scoring_metrics: Record<
      string,
      { value: number; evidence?: string; confidence?: "high" | "medium" | "low" }
    >;
    published_date: string;
  }>;
  rankingsHistory?: Array<{
    position: number;
    score: number;
    period: string;
    ranking_periods: {
      period: string;
      display_name: string;
      calculation_date: string;
    };
  }>;
  newsItems?: Array<{
    id: string;
    title: string;
    summary?: string;
    url?: string;
    source?: string;
    published_at: string;
    category?: string;
    type?: string;
  }>;
}

interface Tool {
  id: string;
  slug?: string;
  name: string;
  category: string;
  status: "active" | "beta" | "deprecated" | "discontinued" | "acquired";
  info?: ToolInfo;
  website_url?: string;
  github_repo?: string;
  description?: string;
  tagline?: string;
  pricing_model?: string;
  license_type?: string;
  logo_url?: string;
}

interface ToolDetailClientProps {
  slug: string;
  lang: string;
  dict: Dictionary;
  /** #193: the server-rendered profile block, shown under the Overview card in every state. */
  profile?: ReactNode;
  /** #329: a model's version (`modelVersion`); null or absent shows nothing. */
  version?: string | null;
}

export function ToolDetailClient({ slug, lang, dict, profile, version }: ToolDetailClientProps) {
  const [tool, setTool] = useState<Tool | null>(null);
  const [toolData, setToolData] = useState<ToolDetailData | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function fetchToolDetails() {
      try {
        const response = await fetch(`/api/semantic/v1/tools/${encodeURIComponent(slug)}/details`);
        if (!response.ok) {
          throw new Error("Failed to fetch tool details");
        }

        const data = await response.json();

        setTool(data.tool);
        setToolData(data);
      } catch (error) {
        console.error("Failed to fetch tool details", error);
      } finally {
        setLoading(false);
      }
    }

    fetchToolDetails();
  }, [slug]);

  if (loading) {
    return (
      <div className="aipr-reading-pane">
        <div className="flex items-center justify-center h-64">
          <p className="text-muted-foreground">{dict.common.loading}</p>
        </div>
        {/* #193: the server HTML carries the profile block before the client data loads. */}
        {profile}
      </div>
    );
  }

  if (!tool) {
    return (
      <div className="aipr-reading-pane">
        <div className="flex flex-col items-center justify-center h-64">
          <p className="text-muted-foreground mb-4">{dict.tools.notFound}</p>
          <Button asChild>
            <Link href={`/${lang}/tools`}>{dict.tools.backToTools}</Link>
          </Button>
        </div>
        {profile}
      </div>
    );
  }

  // Extract data from tool
  const info = tool.info || {};
  const links = info["links"] || {};
  const product = info["product"] || {};
  const business = info["business"] || {};
  const metrics = info["metrics"] || {};

  const websiteUrl = links["website"] || tool.website_url || info["website"];
  const githubUrl = links["github"] || tool.github_repo;
  const description = product["description"] || tool.description;
  const tagline = product["tagline"] || tool.tagline;

  // #175: outbound clicks send the tool slug and destination host, never the full URL.
  const trackOutbound = (url: string, linkType: "website" | "github") => (): void => {
    const domain = linkDomain(url);
    if (domain) {
      trackEvent("tool_outbound_click", { tool_slug: tool.slug || slug, link_domain: domain, link_type: linkType });
    }
  };

  // Transform pricing data to expected format
  const pricingPlans = business["pricing_details"]
    ? Object.entries(business["pricing_details"]).map(([planName, details], index) => {
        // Extract price from the details string (basic parsing)
        const detailsStr = details ? String(details) : "";
        const priceMatch = detailsStr.match(/\$(\d+)\/month/);
        const price = priceMatch?.[1]
          ? parseInt(priceMatch[1], 10)
          : planName.toLowerCase().includes("free")
            ? 0
            : undefined;

        return {
          id: `${tool.id}-${index}`,
          tool_id: tool.id,
          plan_name: planName,
          price_monthly: price,
          price_annually: undefined,
          currency: "USD",
          billing_cycle: "monthly",
          features: [detailsStr],
          limits: {},
          is_primary:
            planName.toLowerCase().includes("pro") || planName.toLowerCase().includes("standard"),
          is_active: true,
        };
      })
    : undefined;

  return (
    <div className="aipr-reading-pane max-w-6xl">
      {/* Header */}
      <div className="mb-8">
        <div className="flex items-center gap-2 text-sm text-muted-foreground mb-2">
          <Link href={`/${lang}/tools`} className="hover:text-foreground">
            {dict.navigation.tools}
          </Link>
          <span>/</span>
          <span>{tool.name}</span>
        </div>

        {/* Category Badge - Centered on mobile */}
        <div className="mb-4 md:hidden flex justify-center gap-2">
          <Badge className="capitalize px-4 py-1 text-xs">{tool.category.replace(/-/g, " ")}</Badge>
          {toolData?.ranking && (
            <Badge variant="outline" className="text-primary border-primary px-4 py-1 text-xs">
              Rank #{toolData.ranking.rank}
            </Badge>
          )}
        </div>

        <div className="flex flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
          <div className="flex items-start gap-4">
            <ToolIcon
              name={tool.name}
              slug={tool.slug || slug}
              logo={detailIconPath(tool.slug || slug, tool.logo_url)} // #592
              size={64}
              className="flex-shrink-0 mt-1"
            />
            <div>
              <h1 className="aipr-title break-words">{tool.name}</h1>
              <div className="flex items-center gap-2 flex-wrap">
                <Badge className="capitalize hidden md:inline-flex">
                  {tool.category.replace(/-/g, " ")}
                </Badge>
                <StatusIndicator status={tool.status} showLabel />
                {/* #329: the model's version, only when it has one. */}
                {version ? (
                  <Badge variant="outline" data-testid="model-version">
                    Version {version}
                  </Badge>
                ) : null}
                {/* Current Ranking Display */}
                {toolData?.ranking && (
                  <Badge variant="outline" className="text-primary border-primary">
                    Rank #{toolData.ranking.rank}
                  </Badge>
                )}
              </div>
            </div>
          </div>

          {/* Desktop buttons */}
          <div className="hidden md:flex gap-2">
            {websiteUrl && (
              <Button asChild>
                <a href={websiteUrl} target="_blank" rel="noopener noreferrer" onClick={trackOutbound(websiteUrl, "website")}>
                  {dict.tools.detail.visitWebsite}
                </a>
              </Button>
            )}
            {githubUrl && (
              <Button variant="outline" asChild>
                <a href={githubUrl} target="_blank" rel="noopener noreferrer" onClick={trackOutbound(githubUrl, "github")}>
                  GitHub
                </a>
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Overview Card */}
      <Card className="mb-8">
        <CardHeader>
          <CardTitle>{dict.tools.detail.overview}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <h3 className="font-semibold mb-1">{dict.tools.detail.description}</h3>
            <p className="text-muted-foreground">
              {description || tagline || dict.tools.defaultDescription}
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <p className="text-sm text-muted-foreground">{dict.tools.detail.company}</p>
              <p className="font-medium">{tool.info?.company?.name || dict.common.notAvailable}</p>
            </div>
            {/* #193: rank and score moved to the profile block's "Score and rank" section. */}
          </div>
        </CardContent>
      </Card>

      {profile}

      {/* Tool Detail Tabs */}
      <ToolDetailTabs
        tool={tool}
        ranking={toolData?.ranking}
        metrics={toolData?.metrics || metrics}
        metricHistory={toolData?.metricHistory}
        rankingsHistory={toolData?.rankingsHistory}
        newsItems={toolData?.newsItems}
        pricingPlans={pricingPlans}
        dict={dict}
      />

      {/* Mobile Visit Site button - centered below content */}
      <div className="mt-8 flex flex-col items-center gap-3 md:hidden">
        {websiteUrl && (
          <Button asChild size="lg" className="w-full max-w-xs">
            <a href={websiteUrl} target="_blank" rel="noopener noreferrer" onClick={trackOutbound(websiteUrl, "website")}>
              {dict.tools.detail.visitWebsite}
            </a>
          </Button>
        )}
        {githubUrl && (
          <Button variant="outline" asChild size="lg" className="w-full max-w-xs">
            <a href={githubUrl} target="_blank" rel="noopener noreferrer" onClick={trackOutbound(githubUrl, "github")}>
              {dict.tools.detail.viewGithub}
            </a>
          </Button>
        )}
      </div>
    </div>
  );
}
