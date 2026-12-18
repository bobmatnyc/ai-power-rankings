import { jsonResponse } from "@/lib/semantic/errors";
import { v1Catalogue } from "@/lib/semantic/catalogue";

/** ai-T25: `GET /api/semantic/v1` is the catalogue generated from the operation registry. Test: tests/unit/semantic-catalogue-t25.test.ts */
export async function GET() {
  return jsonResponse(v1Catalogue());
}
