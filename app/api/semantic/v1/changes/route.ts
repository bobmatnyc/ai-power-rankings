import { runOperation } from "@/lib/semantic/run";

// ai-T25: semantic API v1 `compare_rank`; see lib/semantic/registry.ts. Test: tests/unit/semantic-catalogue-t25.test.ts
export async function GET(request: Request) {
  return runOperation("compare_rank", request);
}
