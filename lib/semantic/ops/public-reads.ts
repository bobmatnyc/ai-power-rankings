import { NextRequest } from "next/server";
import { SemanticError } from "../errors";

/**
 * Adapt existing public read handlers in process. Only the explicitly registered GET
 * and validated arguments reach a handler. Never forward cookies, debug flags or a
 * caller-supplied URL. Conventional cache headers and errors stay on the old routes.
 */
export function readRequest(params: Record<string, string | number> = {}) {
  const url = new URL("https://internal.invalid/");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return new NextRequest(url);
}

export async function publicResult(response: Response): Promise<Record<string, unknown>> {
  if (response.status === 404) throw new SemanticError("resource_not_found", 404, "No published result");
  if (response.status === 503) throw new SemanticError("source_unavailable", 503, "Source unavailable");
  if (!response.ok) throw new SemanticError("internal_error", 500, "Read failed");
  const body = await response.json();
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid public read");
  return body;
}

export async function getSummary() {
  const { getLatestStoredSummary } = await import("@/lib/services/monthly-report.repository");
  const stored = await getLatestStoredSummary();
  if (!stored) throw new SemanticError("resource_not_found", 404, "No published report");
  const { period, version, content, generatedAt, metadata } = stored;
  return { summary: { period, version, content, generatedAt, metadata } };
}

export async function getUpdates(days: number) {
  const { GET } = await import("@/app/api/whats-new/route");
  return publicResult(await GET(readRequest({ days })));
}
