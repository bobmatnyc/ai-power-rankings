import { describe, expect, it } from "vitest";
import {
  TEASER_MAX_CHARS,
  isNavBoilerplate,
  needsFullText,
  resolvePublisherUrl,
} from "../../lib/services/teaser-detection";

/**
 * Why: #476 — snippets over 500 chars that were still truncated or boilerplate
 * were scored as the article, and a google.com/url redirect reached fetch/dedup.
 */

const PROSE = "Anthropic released a Claude Code update that adds background agents for long tasks. ".repeat(10);

describe("needsFullText (#476)", () => {
  it.each([
    ["short snippet", "x".repeat(TEASER_MAX_CHARS)],
    ["[...] fragment", `${PROSE} The rest of the story [...] continues on the site.`],
    ["[…] fragment", `${PROSE} […]`],
    ["trailing ellipsis", `${PROSE} and then the company said…`],
    ["read more link", `${PROSE} Read more at the publisher.`],
    ["continue reading", `${PROSE} Continue reading`],
    ["error page", `Oops, something went wrong. ${PROSE}`],
  ])("flags %s", (_label, content) => {
    expect(needsFullText(content)).toBe(true);
  });

  it("flags a nav-menu extraction longer than the length cutoff", () => {
    const nav = ["Home", "News", "Finance", "Sports", "[Mail](https://mail.example)", "Weather", "Shopping", "Video"]
      .map((item) => `${item} ${" ".repeat(80)}`)
      .join("\n");
    expect(nav.length).toBeGreaterThan(TEASER_MAX_CHARS);
    expect(isNavBoilerplate(nav)).toBe(true);
    expect(needsFullText(nav)).toBe(true);
  });

  it("does not flag full article prose", () => {
    expect(needsFullText(PROSE)).toBe(false);
  });

  it("does not flag an article that mentions 'oops' past its opening", () => {
    expect(needsFullText(`${PROSE} The engineer said oops when the agent ran. ${PROSE}`)).toBe(false);
  });
});

// #555: the 2026-12-12 openai.com launch page body (937 chars) whose menu lines
// carry "(opens in a new window)" and so ran past the 4-word line rule.
const OPENAI_NAV_BODY = [
  "Skip to main content",
  "* [Research](https://openai.com/research/)(opens in a new window)",
  "* [Safety](https://openai.com/safety/)(opens in a new window)",
  "* [For Business](https://openai.com/business/)(opens in a new window)",
  "* [For Developers](https://openai.com/api/)(opens in a new window)",
  "* [ChatGPT](https://chatgpt.com/)(opens in a new window)",
  "* [Sora](https://openai.com/sora/)(opens in a new window)",
  "* [Codex](https://openai.com/codex/)(opens in a new window)",
  "* [Stories](https://openai.com/stories/)(opens in a new window)",
  "* [Company](https://openai.com/about/)(opens in a new window)",
  "* [Careers](https://openai.com/careers/)(opens in a new window)",
  "* [News](https://openai.com/news/)(opens in a new window)",
  "* API Platform(opens in a new window)",
  "* Foundation(opens in a new window).",
  "Log in Try ChatGPT(opens in a new window)",
  "Introducing GPT-6.3 Astra | OpenAI",
  "GPT-6.3 Astra is our newest model for agentic coding and long-horizon tasks.",
].join("\n");

const PARAGRAPH =
  "OpenAI released GPT-6.3 Astra today, a model tuned for agentic coding that keeps long tasks on track across many files.";

describe("nav-heavy vendor pages (#555)", () => {
  it("flags the 937-char openai.com nav body", () => {
    expect(OPENAI_NAV_BODY.length).toBe(937);
    expect(isNavBoilerplate(OPENAI_NAV_BODY)).toBe(true);
    expect(needsFullText(OPENAI_NAV_BODY)).toBe(true);
  });

  it("flags the same body with its whitespace collapsed to one line", () => {
    const collapsed = OPENAI_NAV_BODY.replace(/\s+/g, " ");
    expect(collapsed.length).toBeGreaterThan(TEASER_MAX_CHARS);
    expect(needsFullText(collapsed)).toBe(true);
  });

  it("does not flag a prose article", () => {
    const article = Array.from({ length: 6 }, () => PARAGRAPH).join("\n\n");
    expect(isNavBoilerplate(article)).toBe(false);
    expect(needsFullText(article)).toBe(false);
  });

  it("does not flag a prose article with two '(opens in a new window)' links", () => {
    const article = [
      PARAGRAPH,
      `The [system card](https://openai.com/astra-card)(opens in a new window) lists the evaluations. ${PARAGRAPH}`,
      PARAGRAPH,
      `Pricing is on the [API page](https://openai.com/api/pricing)(opens in a new window) for all tiers. ${PARAGRAPH}`,
      PARAGRAPH,
    ].join("\n\n");
    expect(isNavBoilerplate(article)).toBe(false);
    expect(needsFullText(article)).toBe(false);
    const oneLine = article.replace(/\s+/g, " ");
    expect(needsFullText(oneLine)).toBe(false);
  });
});

describe("resolvePublisherUrl (#476)", () => {
  it.each([
    [
      "https://www.google.com/url?rct=j&sa=t&url=https%3A%2F%2Fpublisher.example%2Fstory&ct=ga",
      "https://publisher.example/story",
    ],
    ["https://google.co.uk/url?q=https://publisher.example/a?b=1", "https://publisher.example/a?b=1"],
  ])("unwraps %s", (input, expected) => {
    expect(resolvePublisherUrl(input)).toBe(expected);
  });

  it.each([
    ["non-google host", "https://example.com/url?url=https://publisher.example/x"],
    ["google non-redirect path", "https://www.google.com/search?q=https://publisher.example/x"],
    ["redirect without target", "https://www.google.com/url?sa=t"],
    ["non-http target", "https://www.google.com/url?url=javascript:alert(1)"],
    ["unparseable", "not a url"],
  ])("leaves %s unchanged", (_label, input) => {
    expect(resolvePublisherUrl(input)).toBe(input);
  });
});
