import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DELIVERABLE_WEBHOOK_EVENTS } from "@ballast/domain-types";

/**
 * PRD section 9 is the route list integrators read. This keeps it in step with the code (#923):
 * a route added, removed or renamed under `src/routes` or in `server.ts` fails here until the
 * document says the same. It reads the source instead of building the app, so it also sees
 * routes that are only registered under a flag (`/v1/auth/dev-login`).
 */
const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, "..");
const repoRoot = resolve(srcDir, "../../..");

/** `METHOD /path` for every `app.<method>("<path>"` in a source file, with `:id` written `{id}`. */
function routesIn(source: string): string[] {
  const out: string[] = [];
  // The generic argument can span lines (`app.delete<{ Params: ... }>(\n "/v1/..."`), so it is
  // matched up to the opening parenthesis, not to the end of the line.
  const registration = /\bapp\.(get|post|put|patch|delete)(?:<[^(]*>)?\(\s*"([^"]+)"/g;
  for (const match of source.matchAll(registration)) {
    out.push(`${match[1]!.toUpperCase()} ${match[2]!.replace(/:([A-Za-z]+)/g, "{$1}")}`);
  }
  return out;
}

function registeredRoutes(): string[] {
  const files = readdirSync(join(srcDir, "routes"))
    .filter((name) => name.endsWith(".ts") && !name.includes(".test."))
    .map((name) => join(srcDir, "routes", name));
  files.push(join(srcDir, "server.ts"));
  return files.flatMap((file) => routesIn(readFileSync(file, "utf8"))).sort();
}

/** Section 9 of the PRD: from its heading to the next second-level heading. */
function prdSection9(): string {
  const prd = readFileSync(join(repoRoot, "PRD.md"), "utf8").replace(/\r\n/g, "\n");
  const start = prd.indexOf("\n## 9. API (v1)\n");
  expect(start, "PRD.md has a '## 9. API (v1)' heading").toBeGreaterThan(-1);
  const end = prd.indexOf("\n## ", start + 1);
  return prd.slice(start, end === -1 ? undefined : end);
}

/** `METHOD /path` for every route line in the section's list. A `?query=` suffix is not part of the path. */
function documentedRoutes(section: string): string[] {
  const out: string[] = [];
  for (const line of section.split("\n")) {
    const match = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/\S+)/.exec(line);
    if (match) out.push(`${match[1]} ${match[2]!.split("?")[0]}`);
  }
  return out.sort();
}

describe("PRD section 9 lists the routes the API serves (#923)", () => {
  const registered = registeredRoutes();
  const section = prdSection9();
  const documented = documentedRoutes(section);

  it("finds the routes in the source", () => {
    // A floor, so a regex that stops matching cannot make the comparison below pass on two empty lists.
    expect(registered.length).toBeGreaterThanOrEqual(40);
    expect(registered).toContain("POST /v1/tx/submit");
    expect(registered).toContain("DELETE /v1/credit-lines/{id}/pledges/{pledgeId}");
    expect(registered).toContain("GET /healthz");
  });

  it("documents every registered route", () => {
    const missing = registered.filter((route) => !documented.includes(route));
    expect(missing, "routes in the code that PRD section 9 does not list").toEqual([]);
  });

  it("documents no route that is not registered", () => {
    const stale = documented.filter((route) => !registered.includes(route));
    expect(stale, "routes PRD section 9 lists that the code does not register").toEqual([]);
  });

  it("lists each route once", () => {
    expect(new Set(documented).size).toBe(documented.length);
    expect(new Set(registered).size).toBe(registered.length);
  });

  it("marks exactly the deliverable webhook events as deliverable, and the rest as reserved", () => {
    const rows = [...section.matchAll(/^\| `([a-z_.0-9]+)` \| (Deliverable|Reserved)/gm)].map((m) => [m[1], m[2]]);
    const deliverable = rows.filter(([, status]) => status === "Deliverable").map(([event]) => event);
    const reserved = rows.filter(([, status]) => status === "Reserved").map(([event]) => event);
    expect(deliverable.sort()).toEqual([...DELIVERABLE_WEBHOOK_EVENTS].sort());
    // The two names the type reserves and nothing emits yet.
    expect(reserved.sort()).toEqual(["repo.defaulted", "repo.unwind_due"]);
  });
});
