import { ImageResponse } from "next/og";
import type { NextRequest } from "next/server";
import { clipText, parseBoundedInt } from "@/lib/og-params";

// Edge runtime is automatically used by ImageResponse - no need to declare explicitly

interface ToolOGParams {
  name: string;
  category: string;
  rank?: number;
  score?: number;
  company?: string;
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    // #510: params are clipped and range-checked so a bad value drops the element instead of
    // breaking the render. `logo` is ignored: Satori fetched any URL given to <img src>.
    const toolData: ToolOGParams = {
      name: clipText(searchParams.get("name"), 60) ?? "AI Tool",
      category: clipText(searchParams.get("category"), 40) ?? "AI Assistant",
      rank: parseBoundedInt(searchParams.get("rank"), 1, 9999),
      score: parseBoundedInt(searchParams.get("score"), 0, 100),
      company: clipText(searchParams.get("company"), 60),
    };

    // Category color mapping
    const getCategoryColor = (category: string): string => {
      const colors: Record<string, string> = {
        "code-assistant": "#3b82f6", // blue
        "image-generation": "#10b981", // emerald
        "text-generation": "#8b5cf6", // violet
        "data-analysis": "#f59e0b", // amber
        automation: "#ef4444", // red
        chatbot: "#06b6d4", // cyan
        search: "#84cc16", // lime
        productivity: "#ec4899", // pink
      };
      return colors[category] || "#6366f1"; // default indigo
    };

    const categoryColor = getCategoryColor(toolData.category);

    return new ImageResponse(
      <div
        style={{
          height: "100%",
          width: "100%",
          display: "flex",
          flexDirection: "column",
          backgroundColor: "#0f172a", // slate-900
          backgroundImage: `
              radial-gradient(600px circle at 0px 0px, ${categoryColor}15, transparent),
              radial-gradient(600px circle at 100% 100%, ${categoryColor}10, transparent)
            `,
          fontFamily: "Inter, system-ui, -apple-system, sans-serif",
          position: "relative",
        }}
      >
        {/* Header with category and rank */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "40px 60px 0 60px",
          }}
        >
          {/* Category badge */}
          <div
            style={{
              backgroundColor: categoryColor,
              color: "white",
              padding: "12px 24px",
              borderRadius: "24px",
              fontSize: "24px",
              fontWeight: "600",
              textTransform: "capitalize",
            }}
          >
            {toolData.category.replace(/-/g, " ")}
          </div>

          {/* Rank badge */}
          {toolData.rank !== undefined && (
            <div
              style={{
                backgroundColor: "#1e293b", // slate-800
                border: `2px solid ${categoryColor}`,
                color: "white",
                padding: "16px 32px",
                borderRadius: "32px",
                fontSize: "32px",
                fontWeight: "bold",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {`Rank #${toolData.rank}`}
            </div>
          )}
        </div>

        {/* Main content */}
        <div
          style={{
            display: "flex",
            flex: 1,
            alignItems: "center",
            padding: "40px 60px",
            gap: "48px",
          }}
        >
          {/* Tool info */}
          <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
            {/* Tool name */}
            <div
              style={{
                fontSize: "64px",
                fontWeight: "800",
                color: "white",
                lineHeight: "1.1",
                marginBottom: "16px",
                letterSpacing: "-0.02em",
              }}
            >
              {toolData.name}
            </div>

            {/* Company name */}
            {toolData.company && (
              <div
                style={{
                  fontSize: "28px",
                  color: "#94a3b8", // slate-400
                  marginBottom: "24px",
                  fontWeight: "500",
                }}
              >
                {/* #510: one text node; "by {x}" is two, which Satori rejects without display:flex. */}
                {`by ${toolData.company}`}
              </div>
            )}

            {/* Score display */}
            {toolData.score !== undefined && (
              <div style={{ display: "flex", alignItems: "center", gap: "16px" }}>
                <div
                  style={{
                    fontSize: "24px",
                    color: "#e2e8f0", // slate-200
                    fontWeight: "600",
                  }}
                >
                  Overall Score:
                </div>
                <div
                  style={{
                    backgroundColor: categoryColor,
                    color: "white",
                    padding: "8px 20px",
                    borderRadius: "20px",
                    fontSize: "28px",
                    fontWeight: "bold",
                  }}
                >
                  {/* #510: one text node, as above. */}
                  {`${toolData.score}/100`}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer branding */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "0 60px 40px 60px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              color: "#64748b", // slate-500
              fontSize: "24px",
              fontWeight: "600",
            }}
          >
            <div style={{ marginRight: "12px", fontSize: "32px" }}>📊</div>
            AI Power Rankings
          </div>

          {/* Decorative gradient line */}
          <div
            style={{
              width: "200px",
              height: "4px",
              background: `linear-gradient(90deg, transparent, ${categoryColor}, transparent)`,
              borderRadius: "2px",
            }}
          />
        </div>
      </div>,
      {
        width: 1200,
        height: 630,
      }
    );
  } catch (e) {
    console.error("Tool OG Image generation error:", e);
    return new Response("Failed to generate tool image", { status: 500 });
  }
}
