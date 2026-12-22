"use client";

import { useI18n } from "@/i18n/client";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { SignedOutDirect } from "./clerk-direct-components";

/** Public pages have no Clerk provider. Register on the localized auth route,
 * then let the reader opt in explicitly on the existing preferences form. */
export function SignupUpdatesButton({ lang, header = false }: { lang: string; header?: boolean }) {
  const { dict } = useI18n();
  const preferences = `/${lang}/contact/default`;
  return (
    <SignedOutDirect>
      <Button asChild size="sm" variant={header ? "default" : "link"} className="aipr-register">
        <Link href={{ pathname: `/${lang}/sign-up`, query: { redirect_url: preferences } }} prefetch={false}>
          {lang === "en" ? "Register for updates" : dict.common.signupForUpdates.replace(/\s*→$/, "")}
        </Link>
      </Button>
    </SignedOutDirect>
  );
}
