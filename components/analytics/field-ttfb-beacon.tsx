"use client";

import { useEffect } from "react";
import { installFieldTtfbBeacon } from "@/lib/field-ttfb/client";

/**
 * #499: mounts the field TTFB beacon. Renders nothing; installs after hydration and
 * sends after `load`, so it cannot delay rendering. Production builds only, like
 * DeferredAnalytics. `renderedAt` is the server time the root layout rendered, which is
 * how the endpoint tells a fresh render from a cached document (lib/field-ttfb/server.ts).
 */
export function FieldTtfbBeacon({ renderedAt }: { renderedAt: number }) {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    return installFieldTtfbBeacon(window, renderedAt);
  }, [renderedAt]);
  return null;
}
