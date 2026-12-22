import { clerkClient } from "@clerk/nextjs/server";
import { emailColors } from "../../../../lib/email/weekly-insights";
import { unsubscribeTarget } from "../../../../lib/email/weekly-unsubscribe";

function page(message: string, status: number, confirm = false) {
  return new Response(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>AiPR Weekly Insights</title></head><body style="font:17px/1.6 system-ui;color:${emailColors.ink};padding:32px;max-width:36rem">
    <h1>AiPR Weekly Insights</h1><p>${message}</p>
    ${confirm ? `<form method="post"><button name="List-Unsubscribe" value="One-Click" style="font:inherit;color:white;border:none;background:${emailColors.accent};border-radius:6px;padding:10px 18px">Unsubscribe</button></form>` : ""}
    <p><a href="/en/contact/default">Manage email preferences</a></p></body></html>`, {
    status, headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

const invalid = () => page("This link is no longer valid. You can still change your email preferences below.", 400);

// Link scanners must never unsubscribe people. Only the submitted form or a mail client's POST acts.
export function GET(request: Request) {
  return unsubscribeTarget(request) ? page("Stop receiving the weekly digest?", 200, true) : invalid();
}

export async function POST(request: Request) {
  const target = unsubscribeTarget(request);
  if (!target) return invalid();
  const form = await request.formData().catch(() => null);
  if (form?.get("List-Unsubscribe") !== "One-Click") return invalid();
  try {
    const { users } = await clerkClient();
    const user = await users.getUser(target.userId);
    if (user.primaryEmailAddressId !== target.emailId) return invalid();
    if (user.unsafeMetadata.newsletter_subscribed === true) {
      await users.updateUserMetadata(target.userId, { unsafeMetadata: { newsletter_subscribed: false } });
    }
    return page("You’re unsubscribed from AiPR Weekly Insights.", 200);
  } catch {
    return page("We couldn’t update your subscription. Please try again.", 502);
  }
}
