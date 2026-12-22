import { Resend } from "resend";
import { weeklyInsightsEmail } from "@/lib/email/weekly-insights";
import { getStoredDigest } from "@/lib/services/weekly-digest.repository";

export const dynamic = "force-dynamic";

// One production proof for the owner. No subscriber lookup or caller-supplied recipients.
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return new Response(null, { status: 401 });
  if (process.env.VERCEL_ENV !== "production" || new Date().toISOString().slice(0,10) !== "2026-12-22") {
    return new Response(null, { status: 204 });
  }
  const digest = await getStoredDigest("2026-W51");
  if (!digest) return new Response(null, { status: 404 });
  const { data, error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
    ...weeklyInsightsEmail(digest), to: "bob@matsuoka.com",
  }, { idempotencyKey: "aipr-insights-proof-2026-W51" });
  if (error || !data?.id) {
    console.error("Insights proof failed", error?.name);
    return new Response(null, { status: 502 });
  }
  return new Response(null, { status: 200 });
}
