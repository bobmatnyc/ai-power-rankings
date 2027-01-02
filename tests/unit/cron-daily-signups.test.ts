import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { GET } from "../../app/api/cron/daily-signups/route";

const { list, send } = vi.hoisted(() => ({ list: vi.fn(), send: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ clerkClient: async () => ({ users: { getUserList: list } }) }));
vi.mock("resend", () => ({ Resend: class { emails = { send }; } }));

const call = (authorization = "Bearer test") =>
  GET(new Request("https://aipowerranking.com/api/cron/daily-signups", { headers: { authorization } }));
const user = (id: string, at: string, subscribed = false) => ({
  id, createdAt: Date.parse(at), unsafeMetadata: { newsletter_subscribed: subscribed },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-02T13:00:00Z"));
  vi.stubEnv("CRON_SECRET", "test");
  vi.stubEnv("VERCEL_ENV", "production");
  send.mockResolvedValue({ data: { id: "sent" } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("rejects unauthenticated requests and never sends from previews", async () => {
  expect((await call("bad")).status).toBe(401);
  vi.stubEnv("VERCEL_ENV", "preview");
  expect((await call()).status).toBe(204);
  vi.stubEnv("CRON_SECRET", "");
  expect((await call("Bearer ")).status).toBe(401);
  expect(list).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("includes both ends of the 25-hour New York day and counts opt-ins separately", async () => {
  const late = user("private-user", "2026-11-02T04:59:59.999Z", true);
  list.mockResolvedValueOnce({ data: [user("today","2026-11-02T05:00Z"), late], totalCount: 5 })
    .mockResolvedValueOnce({ data: [late, user("early","2026-11-01T04:00Z"), user("older","2026-11-01T03:59Z")], totalCount: 5 });
  expect((await call()).status).toBe(200);
  expect(list).toHaveBeenLastCalledWith({ limit: 100, offset: 2, orderBy: "-created_at" });
  expect(send).toHaveBeenCalledTimes(1);
  const day = "2026-11-01";
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    to: "bob@matsuoka.com", subject: "AiPR · 2 new signups on 2026-11-01",
    text: expect.stringContaining("1 of 2 opted in"),
  }), { idempotencyKey: `aipr-daily-signups-${day}` });
  expect(send.mock.calls[0]?.[0].text).not.toContain("private-user");
});

it("stays silent when nobody joined during the 23-hour spring day", async () => {
  vi.setSystemTime(new Date("2026-03-09T13:00Z"));
  list.mockResolvedValue({ data: [user("today","2026-03-09T04:00Z"), user("older","2026-03-08T04:59Z")], totalCount: 2 });
  expect((await call()).status).toBe(204);
  expect(send).not.toHaveBeenCalled();
});

it("reports provider failures without returning personal data", async () => {
  list.mockRejectedValueOnce(new Error("private")).mockResolvedValue({ data: [user("one","2026-11-01T15:00Z")], totalCount: 1 });
  expect((await call()).status).toBe(502);
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValue({ error: { message: "private" } });
  const response = await call();
  expect(response.status).toBe(502);
  expect(await response.text()).toBe("");
});
