import { runOperation } from "@/lib/semantic/run";

export async function GET(request: Request, context: { params: Promise<{ list: string }> }) {
  return runOperation("get_current_board", request, await context.params);
}
