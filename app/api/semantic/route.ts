import { jsonResponse } from "@/lib/semantic/errors";
import { rootDocument } from "@/lib/semantic/catalogue";

/** ai-T25: `GET /api/semantic` lists the semantic API versions. Test: tests/unit/semantic-catalogue-t25.test.ts */
export async function GET() {
  return jsonResponse(rootDocument());
}
