import { loadNewsArticle } from "@/lib/news-article";
import { SemanticError } from "../errors";

export async function getArticle(slug: string) {
  const detail = await loadNewsArticle(slug, "/api/semantic/v1/news");
  if (!detail) throw new SemanticError("resource_not_found", 404, "Article not found");
  return { article: detail.article, tool: detail.tool, tools: detail.tools };
}
