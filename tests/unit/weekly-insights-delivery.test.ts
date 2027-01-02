import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as deliver, POST as proof } from "../../app/api/cron/weekly-insights/route";
import { GET as view, POST as unsubscribe } from "../../app/api/public/weekly-unsubscribe/route";
import { unsubscribeUrl } from "../../lib/email/weekly-unsubscribe";

const mocks = vi.hoisted(() => ({
  getStoredDigest: vi.fn(), send: vi.fn(),
  users: { getUser: vi.fn(), getUserList: vi.fn(), updateUserMetadata: vi.fn() },
}));
vi.mock("../../lib/services/weekly-digest.repository", () => ({ getStoredDigest: mocks.getStoredDigest }));
vi.mock("@clerk/nextjs/server", () => ({ clerkClient: async () => ({ users: mocks.users }) }));
vi.mock("resend", () => ({ Resend: class { emails = { send: mocks.send }; } }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => undefined }));

const issue = { week: "2026-W51", content: "# Title\n\nNews." };
const reader = {
  id: "user_a", primaryEmailAddressId: "idn_a",
  primaryEmailAddress: { id: "idn_a", verification: { status: "verified" }, emailAddress: "a@example.com" },
  unsafeMetadata: { newsletter_subscribed: true }, privateMetadata: {},
};
const run = (authorization = "Bearer test") =>
  deliver(new Request("https://aipowerranking.com/api/cron/weekly-insights", { headers: { authorization } }));
const url = unsubscribeUrl(reader.id, reader.primaryEmailAddressId, "test");
const post = (link = url) => unsubscribe(new Request(link, {
  method: "POST", body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-21T14:00:00Z"));
  vi.stubEnv("CRON_SECRET", "test");
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("INSIGHTS_PREVIEW", "true");
  vi.stubEnv("WEEKLY_INSIGHTS_EMAIL_ENABLED", "true");
  mocks.getStoredDigest.mockResolvedValue(issue);
  mocks.users.getUserList.mockResolvedValue({ data: [reader], totalCount: 1 });
  mocks.users.getUser.mockResolvedValue(reader);
  mocks.send.mockResolvedValue({ data: { id: "accepted" } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("requires a production cron, enabled delivery and published Insights", async () => {
  expect((await run("bad")).status).toBe(401);
  for (const key of ["VERCEL_ENV", "INSIGHTS_PREVIEW", "WEEKLY_INSIGHTS_EMAIL_ENABLED"]) {
    const value = process.env[key];
    vi.stubEnv(key, undefined);
    expect((await run()).status).toBe(204);
    vi.stubEnv(key, value);
  }
  expect(mocks.getStoredDigest).not.toHaveBeenCalled();
  mocks.getStoredDigest.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...issue, week: "2026-W50" });
  expect((await run()).status).toBe(204);
  expect((await run()).status).toBe(204);
  expect(mocks.users.getUserList).not.toHaveBeenCalled();
});

it("paginates and sends a private message only to the consenting reader, once per week", async () => {
  mocks.users.getUserList.mockResolvedValueOnce({ data: [
    { ...reader, id: "other", unsafeMetadata: {}, privateMetadata: { preferences: { weeklyDigest: true } } },
    { ...reader, id: "already", privateMetadata: { weeklyInsightsSent: issue.week } },
  ], totalCount: 4 }).mockResolvedValueOnce({ data: [reader, reader], totalCount: 4 });
  expect((await run()).status).toBe(200);
  expect(mocks.getStoredDigest).toHaveBeenCalledWith(issue.week);
  expect(mocks.users.getUser).toHaveBeenCalledTimes(1);
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({
    to: "a@example.com", headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    text: expect.stringContaining(url),
  }), { idempotencyKey: "aipr-weekly-2026-W51-user_a" });
  expect(mocks.users.updateUserMetadata).toHaveBeenCalledWith(reader.id, { privateMetadata: { weeklyInsightsSent: issue.week } });
});

it.each([
  { banned: true }, { locked: true }, { primaryEmailAddress: null },
  { primaryEmailAddress: { verification: { status: "unverified" } } },
  { unsafeMetadata: { newsletter_subscribed: false } }, { privateMetadata: { weeklyInsightsSent: issue.week } },
])("rechecks eligibility immediately before sending %o", async change => {
  mocks.users.getUser.mockResolvedValue({ ...reader, ...change });
  await run();
  expect(mocks.send).not.toHaveBeenCalled();
});

it("leaves failed deliveries eligible for a retry", async () => {
  mocks.send.mockResolvedValue({ error: { message: "failed" } });
  expect((await run()).status).toBe(502);
  expect(mocks.users.updateUserMetadata).not.toHaveBeenCalled();
});

it("never changes consent on a GET or a tampered or stale unsubscribe request", async () => {
  expect(view(new Request(url)).status).toBe(200);
  expect((await post(url.replace("user_a", "user_b"))).status).toBe(400);
  mocks.users.getUser.mockResolvedValue({ ...reader, primaryEmailAddressId: "new" });
  expect((await post()).status).toBe(400);
  expect(mocks.users.updateUserMetadata).not.toHaveBeenCalled();
});

it("honors one-click unsubscribe without changing any other preferences", async () => {
  expect((await post()).status).toBe(200);
  expect(mocks.users.updateUserMetadata).toHaveBeenCalledWith(reader.id, { unsafeMetadata: { newsletter_subscribed: false } });
});

it("only sends an authorized proof to the fixed owner, with subscriber mail disabled", async () => {
  vi.stubEnv("WEEKLY_INSIGHTS_EMAIL_ENABLED", undefined);
  const endpoint = "https://aipowerranking.com/api/cron/weekly-insights?to=other@example.com";
  expect((await proof(new Request(endpoint, { method: "POST" }))).status).toBe(401);
  expect((await proof(new Request(endpoint, { method: "POST", headers: { authorization: "Bearer test" } }))).status).toBe(200);
  expect(mocks.users.getUserList).not.toHaveBeenCalled();
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ to: "bob@matsuoka.com", subject: expect.stringContaining("[TEST]") }),
    { idempotencyKey: `aipr-insights-proof-${issue.week}` });
});
