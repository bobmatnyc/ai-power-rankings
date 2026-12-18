import { runOperation } from "@/lib/semantic/run";

// ai-T25: semantic API v1 `get_evidence`; see lib/semantic/registry.ts. Test: tests/unit/semantic-catalogue-t25.test.ts
export async function GET(request: Request, context: { params: Promise<{ changeId: string }> }) {
  return runOperation("get_evidence", request, await context.params);
}
