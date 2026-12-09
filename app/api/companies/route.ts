import { type NextRequest, NextResponse } from "next/server";
import { cachedJsonResponse } from "@/lib/api-cache";
import { getDb } from "@/lib/db/connection";
import { companiesRepository } from "@/lib/db/repositories/companies.repository";
import { loggers } from "@/lib/logger";

// Define Company interface for API responses
interface Company {
  id: string;
  slug: string;
  name: string;
  description?: string;
  website?: string;
  founded?: string;
  headquarters?: string;
  size?: string;
  funding_total?: number;
  last_funding_round?: string;
  investors?: string[];
  created_at: string;
  updated_at: string;
}

export async function GET(request: NextRequest) {
  try {
    // Ensure database connection is available
    const db = getDb();
    if (!db) {
      loggers.api.error("Database connection not available");
      return NextResponse.json(
        {
          error: "Database connection unavailable",
          message: "The database service is currently unavailable. Please try again later.",
        },
        { status: 503 }
      );
    }

    const searchParams = request.nextUrl.searchParams;
    const limit = parseInt(searchParams.get("limit") || "50", 10);
    const page = parseInt(searchParams.get("page") || "1", 10);
    const search = searchParams.get("search");
    const size = searchParams.get("size");

    loggers.api.debug("Getting companies from database", { limit, page, search, size });

    let companiesData: Awaited<ReturnType<typeof companiesRepository.findAll>>;

    // Apply filters
    if (search) {
      companiesData = await companiesRepository.search(search);
    } else if (size) {
      companiesData = await companiesRepository.findBySize(size);
    } else {
      companiesData = await companiesRepository.findAll();
    }

    // Convert CompanyData to Company format, normalizing description field
    const companies: Company[] = companiesData.map((company) => ({
      id: company.id,
      slug: company.slug,
      name: company.name,
      description:
        typeof company.description === "string"
          ? company.description
          : Array.isArray(company.description)
            ? company.description
                .map((block) => block.children?.map((child) => child.text).join("") || "")
                .join("\n")
            : undefined,
      website: company.website,
      founded: company.founded,
      headquarters: company.headquarters,
      size: company.size,
      funding_total: company["funding_total"] as number | undefined,
      last_funding_round: company["last_funding_round"] as string | undefined,
      investors: company["investors"] as string[] | undefined,
      created_at: company.created_at || new Date().toISOString(),
      updated_at: company.updated_at || new Date().toISOString(),
    }));

    // Sort alphabetically by name
    companies.sort((a, b) => a.name.localeCompare(b.name));

    // Apply pagination
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const paginatedCompanies = companies.slice(startIndex, endIndex);

    loggers.api.info("Returning companies response from database", {
      companyCount: paginatedCompanies.length,
      totalCompanies: companies.length,
      page,
    });

    return cachedJsonResponse(
      {
        companies: paginatedCompanies,
        total: companies.length,
        page,
        totalPages: Math.ceil(companies.length / limit),
        hasMore: endIndex < companies.length,
        _source: "database",
        _timestamp: new Date().toISOString(),
      },
      "/api/companies"
    );
  } catch (error) {
    loggers.api.error("Companies API error", {
      error: error instanceof Error ? error.message : "Unknown error",
      stack: error instanceof Error ? error.stack : undefined,
    });

    return NextResponse.json(
      {
        error: "Failed to fetch companies",
        message: "An error occurred while fetching companies. Please try again later.",
      },
      { status: 500 }
    );
  }
}
