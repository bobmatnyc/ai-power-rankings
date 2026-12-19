import { runOperation } from "@/lib/semantic/run";

export async function GET(request: Request, context: { params: Promise<{ slug: string }> }) {
  return runOperation("get_article", request, await context.params);
}
