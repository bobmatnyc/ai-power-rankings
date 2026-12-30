"use client";

// CRITICAL FIX: Explicit React import for jsx-dev-runtime stability
import * as React from "react";
import { ScrollDepthTracker } from "@/components/analytics/scroll-depth-tracker";
import { ErrorBoundary } from "@/components/error-boundary";
import {
  SignedInDirect,
  UserButtonDirect,
} from "@/components/auth/clerk-direct-components";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { BuildTimeBadge } from "@/components/layout/build-time-badge";
import { Footer } from "@/components/layout/footer";
import { LanguageSelector } from "@/components/layout/language-selector";
import { DesktopSiteNav, MobileSiteNav } from "@/components/layout/site-nav";
import Link from "next/link";
import { SignupUpdatesButton } from "@/components/auth/signup-updates-button";
import { AiPRBrand } from "@/components/ui/aipr-brand";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { RankingChangesProvider } from "@/contexts/ranking-changes-context";
import { I18nProvider, useI18n } from "@/i18n/client";
import type { Locale } from "@/i18n/config";
import type { Dictionary } from "@/i18n/get-dictionary";
import type { Category } from "@/lib/db/repositories/categories";

// CRITICAL FIX: Stabilize component for HMR
const ClientLayoutContent = React.memo(function ClientLayoutContent({
  children,
  categories,
  insightsNav = false,
}: {
  children: React.ReactNode;
  categories: Category[];
  insightsNav?: boolean;
}) {
  const { lang } = useI18n();

  return (
    <SidebarProvider>
      {/* #175: one scroll_depth (75%) event per page view on every public page */}
      <ScrollDepthTracker />
      <div className="aipr-site min-h-screen flex w-full bg-background">
        <AppSidebar categories={categories} />
        <main className="min-w-0 flex-1 flex flex-col overflow-hidden relative">
          <div
            className="fixed top-0 left-0 right-0 md:left-auto md:relative z-20 bg-background/95 backdrop-blur-sm border-b border-border"
          >
            <div className="aipr-header flex items-center justify-between">
              <div className="flex items-center gap-1">
                <SidebarTrigger className="hover:bg-muted" />
                <Link className="aipr-mobile-brand" href={`/${lang}`}><AiPRBrand /></Link>
                {/* #194: the site nav, from xl up; MobileSiteNav covers smaller widths */}
                <DesktopSiteNav insights={insightsNav} />
              </div>

              <div className="flex-1 flex justify-center">
                {/* #194: shown from 2xl so the header nav fits beside it */}
                <div className="hidden 2xl:block">
                  <BuildTimeBadge />
                </div>
              </div>

              <div className="flex items-center gap-1">
                {/* Language selector */}
                <LanguageSelector />

                {/* Auth buttons - using direct Clerk components */}
                <SignupUpdatesButton lang={lang} header />

                <SignedInDirect>
                  <UserButtonDirect afterSignOutUrl={`/${lang}`} />
                </SignedInDirect>

                <MobileSiteNav insights={insightsNav} />
              </div>
            </div>
          </div>

          <div
            className="flex-1 overflow-auto transition-all duration-300 pt-[58px] md:pt-0"
          >
            <div className="min-h-full flex flex-col">
              <div className="flex-1">{children}</div>
              <Footer insights={insightsNav} />
            </div>
          </div>
        </main>
      </div>
    </SidebarProvider>
  );
});

// CRITICAL FIX: Stabilize main export for HMR
export const ClientLayout = React.memo(function ClientLayout({
  children,
  lang,
  dict,
  categories,
  insightsNav = false,
}: {
  children: React.ReactNode;
  lang: Locale;
  dict: Dictionary;
  categories: Category[];
  /** #198: the server's INSIGHTS_PREVIEW read; adds the Insights nav link. Omitted when off. */
  insightsNav?: boolean;
}) {
  return (
    <ErrorBoundary>
      <I18nProvider dict={dict} lang={lang}>
        <RankingChangesProvider>
          <ClientLayoutContent categories={categories} insightsNav={insightsNav}>
            {children}
          </ClientLayoutContent>
        </RankingChangesProvider>
      </I18nProvider>
    </ErrorBoundary>
  );
});
