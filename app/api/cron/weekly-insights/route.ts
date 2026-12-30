import { clerkClient } from "@clerk/nextjs/server";
import { Resend } from "resend";
import { setTimeout as delay } from "node:timers/promises";
import { weeklyInsightsEmail } from "../../../../lib/email/weekly-insights";
import { unsubscribeUrl } from "../../../../lib/email/weekly-unsubscribe";
import { getStoredDigest } from "../../../../lib/services/weekly-digest.repository";
import { previousIsoWeek } from "../../../../lib/weekly-digest-window";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Generation runs Monday at 07:30 UTC. Only send the published issue for the just-closed week.
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return new Response(null, { status: 401 });
  if (process.env.VERCEL_ENV !== "production" || process.env.WEEKLY_INSIGHTS_EMAIL_ENABLED !== "true" ||
      process.env.INSIGHTS_PREVIEW !== "true") return new Response(null, { status: 204 });

  const { week } = previousIsoWeek(new Date());
  let sent = 0;
  let failures = 0;
  try {
    const digest = await getStoredDigest(week);
    if (!digest || digest.week !== week) return new Response(null, { status: 204 });
    const mail = new Resend(process.env.RESEND_API_KEY?.trim());
    const { users } = await clerkClient();
    const seen = new Set<string>();
    for (let offset = 0; ; ) {
      const { data, totalCount } = await users.getUserList({ orderBy: "+created_at", limit: 100, offset });
      for (const candidate of data) {
        if (candidate.unsafeMetadata.newsletter_subscribed !== true || seen.has(candidate.id) ||
            candidate.privateMetadata.weeklyInsightsSent === week) continue;
        seen.add(candidate.id);
        try {
          if (sent || failures) await delay(600);
          // Recheck immediately before delivery, since consent or the primary address may change.
          const user = await users.getUser(candidate.id);
          const email = user.primaryEmailAddress;
          if (user.banned || user.locked || user.unsafeMetadata.newsletter_subscribed !== true ||
              user.privateMetadata.weeklyInsightsSent === week || email?.verification?.status !== "verified") continue;
          const unsubscribe = unsubscribeUrl(user.id, email.id, secret);
          const result = await mail.emails.send({
            ...weeklyInsightsEmail(digest, unsubscribe), to: email.emailAddress,
            headers: { "List-Unsubscribe": `<${unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
          }, { idempotencyKey: `aipr-weekly-${week}-${user.id}` });
          if (result.error || !result.data?.id) throw new Error("Email submission failed");
          await users.updateUserMetadata(user.id, { privateMetadata: { weeklyInsightsSent: week } });
          sent++;
        } catch {
          failures++;
        }
      }
      offset += data.length;
      if (!data.length || offset >= totalCount) break;
    }
  } catch {
    failures++;
  }
  if (failures) console.error("[weekly-insights] Delivery incomplete", { week, sent, failures });
  return Response.json({ week, sent, failures }, { status: failures ? 502 : 200 });
}

// An authenticated owner can request a proof without enabling the weekly mailing.
// The request cannot specify a recipient or select a subscriber.
export async function POST(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return new Response(null, { status: 401 });
  if (process.env.VERCEL_ENV !== "production" || process.env.INSIGHTS_PREVIEW !== "true") {
    return new Response(null, { status: 204 });
  }
  const { week } = previousIsoWeek(new Date());
  const digest = await getStoredDigest(week);
  if (!digest) return new Response(null, { status: 404 });
  const mail = new Resend(process.env.RESEND_API_KEY?.trim());
  const { data, error } = await mail.emails.send({
    ...weeklyInsightsEmail(digest), to: "bob@matsuoka.com",
  }, { idempotencyKey: `aipr-insights-proof-${week}` });
  if (error) {
    // Only the authenticated operator sees the provider's diagnostic. Never log request data.
    return Response.json({ error: error.name, status: error.statusCode,
      message: error.message.replace(/re_[\w-]+/g, "[redacted]").slice(0, 180) }, { status: 502 });
  }
  return Response.json({ accepted: Boolean(data?.id) }, { status: data?.id ? 200 : 502 });
}
