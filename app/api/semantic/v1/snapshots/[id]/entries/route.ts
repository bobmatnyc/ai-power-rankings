import { runOperation } from "@/lib/semantic/run";

// ai-T25: semantic API v1 `list_entries`; see lib/semantic/registry.ts. Test: tests/unit/semantic-catalogue-t25.test.ts
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return runOperation("list_entries", request, await context.params);
}
