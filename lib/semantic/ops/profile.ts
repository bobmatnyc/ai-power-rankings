import { listOfTool, type RankingList } from "@/lib/rankings/lists";
import { buildToolProfile, type ProfileTool } from "@/lib/tools/tool-profile";
import { getToolProfileRankingData } from "@/lib/tools/tool-profile-data";
import { findToolBySlug } from "@/lib/tools/tool-page-request";
import { SemanticError } from "../errors";
import { semanticLinks } from "../links";

export async function profileForTool(tool: ProfileTool, list: RankingList | null) {
  return buildToolProfile(tool, await getToolProfileRankingData(list));
}

export async function getToolProfile(slug: string) {
  const tool = await findToolBySlug(slug);
  if (!tool) throw new SemanticError("tool_not_found", 404, "Unknown tool", { slug });
  const list = listOfTool(tool["kind"], tool["modality"]);
  return { slug, list, ...await profileForTool(tool, list), links: list ? semanticLinks.list(list) : {} };
}
