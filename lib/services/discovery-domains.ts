/**
 * Domain allowlist for the daily news discovery search.
 *
 * Why: #476 — with no `include_domains`, Tavily returned social, aggregator and
 * general-science pages (facebook.com, digg.com, t.co, cleantechnica,
 * newscientist); 12 of 15 scored candidates in the 2026-11 window had
 * relevance <= 4 and none were ingested.
 * What: One list of apex domains (Tavily matches subdomains) in two parts:
 * tech/developer news publishers, and vendor blogs of the tracked tools.
 * Test: `tests/unit/discovery-domains-476.test.ts`.
 */

/** #476: tech and developer news publishers that cover AI coding tools. */
const NEWS_PUBLISHER_DOMAINS = [
  "techcrunch.com",
  "theverge.com",
  "arstechnica.com",
  "venturebeat.com",
  "infoq.com",
  "theregister.com",
  "zdnet.com",
  "wired.com",
  "thenewstack.io",
  "devclass.com",
  "sdtimes.com",
  "businessinsider.com",
  "theinformation.com",
  "axios.com",
  "cnbc.com",
  "geekwire.com",
  "siliconangle.com",
  "techradar.com",
  "the-decoder.com",
  "marktechpost.com",
  "simonwillison.net",
  "latent.space",
] as const;

/**
 * #476: first-party blog/news domains of tracked tools. Derived from
 * data/json/tools, data/seed/tools.json, scripts and lib website URLs; vendors
 * marked "unconfirmed" are not in the repo's tool data.
 * Exported for the vendor-only supplementary pass (see VENDOR_RELEASE_QUERY).
 */
// #476: exported so the supplementary Tavily pass can search vendor sites only.
export const TOOL_VENDOR_DOMAINS: readonly string[] = [
  "github.blog",
  "cursor.com",
  "anthropic.com",
  "claude.com",
  "openai.com",
  "blog.google", // unconfirmed as a tool site; Gemini/Jules/Code Assist posts
  "windsurf.com",
  "codeium.com",
  "replit.com",
  "jetbrains.com",
  "aws.amazon.com",
  "sourcegraph.com",
  "tabnine.com",
  "devin.ai",
  "cognition.ai", // unconfirmed
  "lovable.dev", // unconfirmed
  "bolt.new", // unconfirmed
  "v0.dev",
  "vercel.com",
  "kiro.dev",
  "aider.chat",
  "cline.bot",
  "continue.dev",
  "zed.dev",
  "roocode.com",
  "kilocode.ai",
  "trae.ai",
  "qoder.com",
  "augmentcode.com",
  "openhands.dev",
  "coderabbit.ai",
  "greptile.com",
  "graphite.dev",
  "mistral.ai",
  "perplexity.ai",
];

/**
 * #476: sent as Tavily `include_domains` by the daily ingestion. Tavily's
 * documented cap (300 domains, not stated in this repo) is far above this
 * list's size.
 */
export const NEWS_INCLUDE_DOMAINS: readonly string[] = [
  ...NEWS_PUBLISHER_DOMAINS,
  ...TOOL_VENDOR_DOMAINS,
];
