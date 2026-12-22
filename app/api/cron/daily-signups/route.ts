import { clerkClient } from "@clerk/nextjs/server";
import { Resend } from "resend";

export const dynamic = "force-dynamic";

const eastern = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" });
const usersUrl = "https://dashboard.clerk.com/apps/app_32t0yFzhGev5g1Wd0yFCXM2U18c/instances/ins_32t2rT6pJA3J9q4jpjBdFkNNK2s/users";

async function registrations(day: string) {
  const client = await clerkClient();
  const seen = new Set<string>();
  let subscribed = 0;
  // Newest first, stopping at the first older day. Compare local calendar
  // dates so the spring and autumn clock changes never skip or repeat an hour.
  for (let offset = 0; ; ) {
    const { data, totalCount } = await client.users.getUserList({
      orderBy: "-created_at", limit: 100, offset,
    });
    for (const user of data) {
      const joined = eastern.format(user.createdAt);
      if (joined < day) return { count: seen.size, subscribed };
      if (joined !== day || seen.has(user.id)) continue;
      seen.add(user.id);
      if (user.unsafeMetadata?.newsletter_subscribed === true) subscribed++;
    }
    offset += data.length;
    if (!data.length || offset >= totalCount) return { count: seen.size, subscribed };
  }
}

export async function GET(request: Request) {
  const secret = process.env["CRON_SECRET"];
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return new Response(null, { status: 401 });
  }
  if (process.env["VERCEL_ENV"] !== "production") {
    return new Response(null, { status: 204 });
  }

  const today = eastern.format(Date.now());
  const day = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  let stage = "Clerk";
  try {
    const { count, subscribed } = await registrations(day);
    if (!count) return new Response(null, { status: 204 });

    stage = "Resend";
    const mail = new Resend(process.env["RESEND_API_KEY"]);
    const result = await mail.emails.send({
      from: "AiPR <noreply@aipowerranking.com>",
      to: "bob@matsuoka.com",
      subject: `AiPR · ${count} new signup${count === 1 ? "" : "s"} on ${day}`,
      text: [
        `${count} new AiPR account${count === 1 ? " was" : "s were"} created on ${day} (New York time).`,
        `${subscribed} of ${count} opted in to newsletter updates.`,
        "",
        `View accounts in Clerk at ${usersUrl}`,
      ].join("\n"),
    }, { idempotencyKey: `aipr-daily-signups-${day}` });
    if (result.error || !result.data?.id) throw new Error("Email submission failed");
    return new Response(null, { status: 200 });
  } catch {
    console.error(`[daily-signups] ${stage} failed for ${day}`);
    return new Response(null, { status: 502 });
  }
}
