import { createHmac, timingSafeEqual } from "node:crypto";

// Bind each opt-out to both the Clerk account and the verified address it received mail at.
export function unsubscribeUrl(userId: string, emailId: string, secret: string) {
  const payload = `${userId}.${emailId}`;
  const signature = createHmac("sha256", secret).update("aipr:weekly:unsubscribe:" + payload).digest("base64url");
  return `https://aipowerranking.com/api/public/weekly-unsubscribe?token=${payload}.${signature}`;
}

export function unsubscribeTarget(request: Request) {
  const secret = process.env.CRON_SECRET;
  const token = new URL(request.url).searchParams.get("token");
  if (!secret || !token || !/^[\w-]{1,128}\.[\w-]{1,128}\.[\w-]{43}$/.test(token)) return null;
  const [userId, emailId] = token.split(".");
  const expected = new URL(unsubscribeUrl(userId, emailId, secret)).searchParams.get("token")!;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected)) ? { userId, emailId } : null;
}
