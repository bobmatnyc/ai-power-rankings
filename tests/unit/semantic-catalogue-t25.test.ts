import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

/**
 * ai-T25: discovery of the semantic API, and the one-registry rule.
 *
 * Why: a caller discovers the operations from `/api/semantic` and `/api/semantic/v1`, so
 *   the catalogue must list exactly the operations that have a route, each with an input
 *   and output schema. A route added without a registry entry, or a registry entry
 *   without a route, would advertise a dead URL or hide a live one.
 * What: walks `app/api/semantic/v1/**` for `route.ts` files, maps each folder to its URL
 *   template, and checks it against the registry and the catalogue in both directions,
 *   including the operation name each route passes to `runOperation`. Checks the version
 *   list, the JSON Schemas, the route-access class, and that the test client covers every
 *   route.
 * Test: `npx vitest run tests/unit/semantic-catalogue-t25.test.ts`. No database, no network.
 */

vi.mock("server-only", () => ({}));

import { GET as rootGET } from "../../app/api/semantic/route";
import { GET as v1GET } from "../../app/api/semantic/v1/route";
import { routeAccess } from "../../lib/route-access";
import { hrefTemplate, OPERATIONS } from "../../lib/semantic/registry";
import { SEMANTIC_ROUTES } from "./helpers/semantic-client-t25";

const ROOT = join(__dirname, "../../app/api/semantic");

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? routeFiles(path) : name === "route.ts" ? [path] : [];
  });
}

/** `app/api/semantic/v1/snapshots/[id]/method/route.ts` -> `/api/semantic/v1/snapshots/{id}/method`. */
const templateOf = (file: string) =>
  `/api/semantic/${relative(ROOT, file).replace(/\/?route\.ts$/, "")}`.replace(/\/$/, "").replace(/\[(\w+)\]/g, "{$1}");

const operationRoutes = routeFiles(join(ROOT, "v1")).filter((f) => templateOf(f) !== "/api/semantic/v1");

describe("GET /api/semantic", () => {
  it("lists the API versions, v1 current", async () => {
    const res = await rootGET();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await res.json()).versions).toEqual([{ version: "1", href: "/api/semantic/v1", status: "current" }]);
  });
});

describe("GET /api/semantic/v1: the catalogue is generated from the one registry", () => {
  it("every registered operation has a route file, and every route file is a registered operation", () => {
    const routeTemplates = operationRoutes.map(templateOf).sort();
    const registryPaths = Object.values(OPERATIONS).map((o) => o.path).sort();
    expect(routeTemplates).toEqual(registryPaths);
    expect(routeTemplates).toHaveLength(21);
  });

  it("each route file runs the operation registered for its path, with the path's params", () => {
    for (const file of operationRoutes) {
      const operation = Object.values(OPERATIONS).find((o) => o.path === templateOf(file))!;
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain(`runOperation("${operation.name}"`);
      expect([...templateOf(file).matchAll(/\{(\w+)\}/g)].map((m) => m[1])).toEqual([...operation.pathParams]);
      expect(source.match(/export (async )?function (\w+)/g), file).toEqual(["export async function GET"]);
    }
  });

  it("the catalogue lists exactly the registry's operations, each with name, version, method, href and schemas", async () => {
    const res = await v1GET();
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body.version).toBe("1");
    expect(Object.keys(body.operations).sort()).toEqual(Object.keys(OPERATIONS).sort());
    for (const operation of Object.values(OPERATIONS)) {
      const entry = body.operations[operation.name];
      expect(entry).toMatchObject({ name: operation.name, version: "1", method: "GET", href: hrefTemplate(operation) });
      expect(entry.inputSchema.type).toBe("object");
      expect(entry.outputSchema.type).toBe("object");
      expect(Object.keys(entry.outputSchema.properties)).toContain("apiVersion");
      for (const param of [...operation.pathParams, ...operation.queryParams]) {
        expect(Object.keys(entry.inputSchema.properties), `${operation.name}.${param}`).toContain(param);
      }
    }
    expect(body.operations.compare_rank.required).toEqual(["list", "toolId", "from", "to"]);
    expect(body.operations.compare_rank.href).toBe("/api/semantic/v1/changes{?list,toolId,from,to}");
    expect(body.conventions.missingVsZero).toMatch(/stored.*0/);
    expect(body.conventional.rankings).toBe("/api/rankings{?list}");
  });

  it("the test client reaches every semantic route file", () => {
    const covered = Object.keys(SEMANTIC_ROUTES).map((folder) => join(ROOT, folder, "route.ts")).sort();
    expect(covered).toEqual(routeFiles(ROOT).sort());
  });
});

describe("route access", () => {
  it.each(["/api/semantic", "/api/semantic/v1", "/api/semantic/v1/changes/c1.x/evidence"])("%s is public", (path) => {
    expect(routeAccess(new NextRequest(`http://localhost${path}`))).toBe("public");
  });

  it("protected prefixes still win", () => {
    expect(routeAccess(new NextRequest("http://localhost/api/data/semantic"))).toBe("protected");
    expect(routeAccess(new NextRequest("http://localhost/api/ai/semantic"))).toBe("protected");
  });
});
