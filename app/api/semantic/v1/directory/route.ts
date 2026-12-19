import { runOperation } from "@/lib/semantic/run";

export async function GET(request: Request) {
  return runOperation("list_tools", request);
}
