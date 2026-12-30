/**
 * An in-process client of the semantic API route handlers (ai-T25 tests).
 *
 * Why: the tests call the real `app/api/semantic/**` route exports, not the registry, so a
 *   route wired to the wrong operation or params fails a test.
 * What: `semanticGet(url)` matches the path against each route's template (the folder
 *   layout, `[param]` segments), calls that route's `GET` with a `Request` and its params,
 *   and returns status, headers and the parsed JSON body.
 * Test: used by `tests/unit/semantic-api-t25.test.ts`, `tests/unit/semantic-compare-t25.test.ts`.
 */
import * as get_current_board from "../../../app/api/semantic/v1/lists/[list]/board/route";
import * as get_tool_profile from "../../../app/api/semantic/v1/tools/[slug]/profile/route";
import * as get_trends from "../../../app/api/semantic/v1/lists/[list]/trends/route";
import * as list_tools from "../../../app/api/semantic/v1/directory/route";
import * as get_tool_details from "../../../app/api/semantic/v1/tools/[slug]/details/route";
import * as recent_tools from "../../../app/api/semantic/v1/directory/recent/route";
import * as list_news from "../../../app/api/semantic/v1/news/route";
import * as recent_news from "../../../app/api/semantic/v1/news/recent/route";
import * as get_article from "../../../app/api/semantic/v1/news/[slug]/article/route";
import * as get_updates from "../../../app/api/semantic/v1/updates/route";
import * as get_summary from "../../../app/api/semantic/v1/updates/summary/route";
import * as get_editorial from "../../../app/api/semantic/v1/editorial/route";
import * as root from "../../../app/api/semantic/route";
import * as v1 from "../../../app/api/semantic/v1/route";
import * as evidence from "../../../app/api/semantic/v1/changes/[changeId]/evidence/route";
import * as changes from "../../../app/api/semantic/v1/changes/route";
import * as current from "../../../app/api/semantic/v1/lists/[list]/snapshots/current/route";
import * as snapshots from "../../../app/api/semantic/v1/lists/[list]/snapshots/route";
import * as lists from "../../../app/api/semantic/v1/lists/route";
import * as entry from "../../../app/api/semantic/v1/snapshots/[id]/entries/[toolId]/route";
import * as entries from "../../../app/api/semantic/v1/snapshots/[id]/entries/route";
import * as method from "../../../app/api/semantic/v1/snapshots/[id]/method/route";
import * as tools from "../../../app/api/semantic/v1/tools/route";

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

/** Route folder (under app/api/semantic) -> its module. */
export const SEMANTIC_ROUTES: Record<string, { GET: unknown }> = {
  "v1/lists/[list]/board": get_current_board,
  "v1/tools/[slug]/profile": get_tool_profile,
  "v1/lists/[list]/trends": get_trends,
  "v1/directory": list_tools,
  "v1/tools/[slug]/details": get_tool_details,
  "v1/directory/recent": recent_tools,
  "v1/news": list_news,
  "v1/news/recent": recent_news,
  "v1/news/[slug]/article": get_article,
  "v1/updates": get_updates,
  "v1/updates/summary": get_summary,
  "v1/editorial": get_editorial,
  "": root,
  "v1": v1,
  "v1/lists": lists,
  "v1/lists/[list]/snapshots": snapshots,
  "v1/lists/[list]/snapshots/current": current,
  "v1/tools": tools,
  "v1/snapshots/[id]/entries": entries,
  "v1/snapshots/[id]/entries/[toolId]": entry,
  "v1/snapshots/[id]/method": method,
  "v1/changes": changes,
  "v1/changes/[changeId]/evidence": evidence,
};

function match(path: string): { handler: Handler; params: Record<string, string> } {
  const segments = path.replace(/^\/api\/semantic\/?/, "").split("/").filter(Boolean);
  for (const [folder, mod] of Object.entries(SEMANTIC_ROUTES)) {
    const pattern = folder.split("/").filter(Boolean);
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const ok = pattern.every((p, i) => {
      const m = p.match(/^\[(\w+)\]$/);
      if (m) {
        params[m[1]!] = decodeURIComponent(segments[i]!);
        return true;
      }
      return p === segments[i];
    });
    if (ok) return { handler: mod.GET as Handler, params };
  }
  throw new Error(`no semantic route for ${path}`);
}

export async function semanticGet(url: string) {
  const { pathname } = new URL(url, "https://example.test");
  const { handler, params } = match(pathname);
  const response = await handler(new Request(new URL(url, "https://example.test")), { params: Promise.resolve(params) });
  return { status: response.status, headers: response.headers, body: (await response.json()) as any };
}
