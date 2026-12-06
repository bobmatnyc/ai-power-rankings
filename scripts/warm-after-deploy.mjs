#!/usr/bin/env node
/**
 * Warms the ISR cache of the public home and rankings pages after a Production deploy (#487).
 *
 * Why: each Production deploy purges the ISR cache; the first visitor then waits
 * for a cold render. This run takes that first request instead.
 * What: reads the GitHub `deployment_status` payload at GITHUB_EVENT_PATH, skips
 * anything but a successful Production deploy, then GETs each page of the shared
 * list in lib/cache/warm-pages.mjs once (#499: home and rankings in every locale;
 * 30 s timeout, 4 in flight, no retry) against BASE_URL (default https://aipowerranking.com) and
 * logs status, x-vercel-cache, age and region. Always exits 0: a failed warm (a
 * thrown request or a non-2xx status) is logged as a GitHub warning and never
 * fails the job or the deployment.
 * Test: `tests/unit/warm-after-deploy-487.test.ts` covers the decisions in
 * scripts/lib/warm-after-deploy.mjs.
 */
import { readFileSync } from "node:fs";
import { fetchPage as fetchWarmPage } from "../lib/cache/warm-pages.mjs";
import { isProductionDeployment, warmAll, warmTargets } from "./lib/warm-after-deploy.mjs";

const TIMEOUT_MS = 30000;
const USER_AGENT = "aipr-post-deploy-warm";

const fetchPage = (url) => fetchWarmPage(url, { timeoutMs: TIMEOUT_MS, userAgent: USER_AGENT });

async function main() {
  let event;
  try {
    event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH || "", "utf8"));
  } catch (err) {
    console.log(`::warning::warm skipped: cannot read GITHUB_EVENT_PATH (${err})`);
    return;
  }
  const env = event?.deployment_status?.environment ?? event?.deployment?.environment;
  const state = event?.deployment_status?.state;
  if (!isProductionDeployment(event)) {
    console.log(`SKIP not a successful Production deployment (environment=${env} state=${state})`);
    return;
  }
  const base = process.env.BASE_URL || "https://aipowerranking.com";
  console.log(`Production deployment succeeded (sha=${event?.deployment?.sha ?? "unknown"}); warming ${base}`);
  const lines = await warmAll(warmTargets(base), fetchPage);
  for (const line of lines) console.log(line);
}

main().catch((err) => {
  console.log(`::warning::warm crashed: ${err}`);
});
