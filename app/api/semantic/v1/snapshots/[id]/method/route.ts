import { runOperation } from "@/lib/semantic/run";

// ai-T25: semantic API v1 `get_method`; see lib/semantic/registry.ts. Test: tests/unit/semantic-catalogue-t25.test.ts
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return runOperation("get_method", request, await context.params);
}
