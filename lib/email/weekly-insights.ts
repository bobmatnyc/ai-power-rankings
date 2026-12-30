import type { RootContent } from "mdast";
import { remark } from "remark";
import { digestBody, digestRange, windowForWeek } from "../weekly-digest-window";

const origin = "https://aipowerranking.com";
export const emailColors = { accent: "#2244dc", ink: "#13213e" };

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// Allow only the formatting used by Insights. Never embed raw HTML, images or arbitrary links.
function render(node: RootContent, html: boolean): string {
  if (node.type === "text" || node.type === "inlineCode") return html ? escape(node.value) : node.value;
  if (!("children" in node)) return "";
  const inner = node.children.map(child => render(child, html)).join("");
  switch (node.type) {
    case "link": {
      if (node.url !== "/" && !/^\/en\/news\/[\w-]+$/.test(node.url)) return inner;
      const href = origin + node.url;
      return html ? `<a style="color:${emailColors.accent}" href="${href}">${inner}</a>` : `${inner} (${href})`;
    }
    case "strong": return html ? `<strong>${inner}</strong>` : inner;
    case "emphasis": return html ? `<em>${inner}</em>` : inner;
    case "paragraph": return html ? `<p style="margin:0 0 16px">${inner}</p>` : inner + "\n\n";
    case "heading": return html ? `<h2 style="font-size:21px;line-height:28px;margin:26px 0 12px">${inner}</h2>` : inner + "\n\n";
    case "list": return html ? `<ul style="padding-left:20px;margin:0">${inner}</ul>` : inner;
    case "listItem": return html ? `<li>${inner}</li>` : "- " + inner;
    default: return inner;
  }
}

export function weeklyInsightsEmail(digest: { week: string; content: string }, unsubscribe?: string) {
  if (!windowForWeek(digest.week)) throw new Error("Invalid Insights week");
  const range = digestRange(digest.week);
  const url = `${origin}/en/insights/weekly/${digest.week}`;
  // The issue links to articles inline. Keep the full source index on the site.
  const body = digestBody(digest.content).split(/^## Sources\s*$/im)[0].trim();
  if (!body) throw new Error("Empty Insights issue");
  const nodes = remark().parse(body).children;
  const content = (html: boolean) => nodes.map(node => render(node, html)).join("").trim();
  const testNote = "This is a test copy. Your subscription settings haven’t changed.";
  const reason = "You opted in to weekly Insights from AiPR.";
  const subject = `${unsubscribe ? "" : "[TEST] "}AiPR Weekly Insights · ${range}`;
  const text = `AiPR Weekly Insights\n${range}\n\n${content(false)}\n\nFull issue and sources: ${url}\n\n${unsubscribe ? reason + "\nUnsubscribe: " + unsubscribe : testNote}`;
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f4f6fb;color:${emailColors.ink};font-family:Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:20px 8px">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background:white;border-top:5px solid ${emailColors.accent}">
  <tr><td style="padding:25px 26px 20px;border-bottom:1px solid #dde3f0">
  <a href="${origin}/en" style="text-decoration:none;font-size:29px;font-weight:bold;letter-spacing:-1px;color:${emailColors.ink}"><span style="color:${emailColors.accent}">///</span> AiPR</a>
  <h1 style="margin:22px 0 6px;font-size:30px;line-height:35px;letter-spacing:-1px">Weekly Insights</h1>
  <div style="font-size:15px;color:#526484">${range}</div></td></tr>
  <tr><td style="padding:24px 26px 30px;font-size:16px;line-height:25px">${content(true)}
  <a href="${url}" style="display:inline-block;background:${emailColors.accent};color:white;padding:11px 18px;border-radius:6px;text-decoration:none;font-weight:bold;margin-top:8px">Read the full issue and sources →</a></td></tr>
  <tr><td style="padding:20px 26px;border-top:1px solid #dde3f0;color:#526484;font-size:13px;line-height:20px">
  ${unsubscribe ? `${reason} <a style="color:${emailColors.accent}" href="${escape(unsubscribe)}">Unsubscribe</a>` : testNote}
  </td></tr></table></td></tr></table></body></html>`;
  return { from: "AiPR Weekly Insights <noreply@aipowerranking.com>", subject, html, text };
}
