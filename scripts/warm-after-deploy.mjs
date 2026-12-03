#!/usr/bin/env node
/**
 * Warms the ISR cache of /en and /en/rankings after a Production deploy (#487).
 *
 * Why: each Production deploy purges the ISR cache; the first visitor then waits
 * for a cold render. This run takes that first request instead.
 * What: reads the GitHub `deployment_status` payload at GITHUB_EVENT_PATH, skips
 * anything but a successful Production deploy, then GETs each page once (30 s
 * timeout, no retry) against BASE_URL (default https://aipowerranking.com) and
 * logs status, x-vercel-cache, age and region. Always exits 0: a failed warm is
 * logged as a GitHub warning and never fails the job or the deployment.
 * Test: `tests/unit/warm-after-deploy-487.test.ts` covers the decisions in
 * scripts/lib/warm-after-deploy.mjs.
 */
import { readFileSync } from "node:fs";
import { isProductionDeployment, warmAll, warmTargets } from "./lib/warm-after-deploy.mjs";

const TIMEOUT_MS = 30000;
const USER_AGENT = "aipr-post-deploy-warm";

async function fetchPage(url) {
  const started = Date.now();
  const res = await fetch(url, {
    redirect: "manual",
    headers: { "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const headers = {};
  res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  // Read the body so the render completes and the response is cached.
  await res.arrayBuffer();
  return { status: res.status, headers, ms: Date.now() - started };
}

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
  for (const line of lines) {
    console.log(line.startsWith("WARM-FAILED") ? `::warning::${line}` : line);
  }
}

main().catch((err) => {
  console.log(`::warning::warm crashed: ${err}`);
});
