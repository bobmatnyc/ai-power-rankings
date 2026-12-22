import { expect, it } from "vitest";
import { weeklyInsightsEmail } from "../../lib/email/weekly-insights";

const issue = {
  week: "2026-W51",
  content: "# Original title\n\nA & B <script>\n\n## The week in short\n- [Tool](/en/news/one)\n- [bad](https://example.com/)\n\n## Sources\n- Duplicate",
};

it("makes a test proof with safe absolute links and no live subscription action", () => {
  const email = weeklyInsightsEmail(issue);
  expect(email.subject).toBe("[TEST] AiPR Weekly Insights · Dec 14 to Dec 20, 2026");
  expect(email.html).toContain("A &amp; B");
  for (const body of [email.html, email.text]) {
    expect(body).toContain("https://aipowerranking.com/en/news/one");
    expect(body).toContain("https://aipowerranking.com/en/insights/weekly/2026-W51");
    expect(body).not.toMatch(/Original title|Duplicate|example.com|<script>|Unsubscribe/);
  }
});

it("includes an opt-out in both email formats for a real subscriber", () => {
  const url = "https://aipowerranking.com/api/unsubscribe?token=example";
  const email = weeklyInsightsEmail(issue, url);
  expect(email.subject).not.toContain("[TEST]");
  for (const part of [email.html, email.text]) expect(part).toContain(url);
});

it("rejects empty or invalid issues", () => {
  expect(() => weeklyInsightsEmail({ ...issue, content: "# Title\n\n" })).toThrow();
  expect(() => weeklyInsightsEmail({ ...issue, week: "2026-W70" })).toThrow();
});
