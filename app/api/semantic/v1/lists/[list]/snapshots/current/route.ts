import { runOperation } from "@/lib/semantic/run";

// ai-T25: semantic API v1 `get_current_snapshot`; see lib/semantic/registry.ts. Test: tests/unit/semantic-catalogue-t25.test.ts
export async function GET(request: Request, context: { params: Promise<{ list: string }> }) {
  return runOperation("get_current_snapshot", request, await context.params);
}
