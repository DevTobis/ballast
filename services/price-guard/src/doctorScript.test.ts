import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

// What each tool prints for its version, on a machine that satisfies every check.
const PROVISIONED: Record<string, string> = {
  node: "v22.12.0",
  pnpm: "10.22.0",
  stellar: "stellar 25.2.0 (abc1234)",
  cargo: "cargo 1.90.0 (abc1234 2025-01-01)",
  python3: "Python 3.9.0",
  openssl: "OpenSSL 3.0.13 30 Jan 2024",
  curl: "curl 8.5.0 (x86_64-pc-linux-gnu)",
  docker: "Docker version 27.1.1, build abc1234",
};

let root: string;
let bash: string;
let counter = 0;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "doctor-"));
  // The scripts run with a PATH holding only stubs, so bash itself has to be found up front.
  bash = spawnSync("bash", ["-c", 'cygpath -m "$BASH" 2>/dev/null || echo "$BASH"'], { encoding: "utf8" }).stdout.trim();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function stub(dir: string, name: string, body: string) {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** Runs a script with only stub tools on PATH. `null` removes a tool. */
function run(
  script: string,
  args: string[],
  tools: Record<string, string | null> = {},
  { wasmTarget = true, env = {} }: { wasmTarget?: boolean; env?: Record<string, string> } = {},
) {
  const bin = path.join(root, `bin${counter++}`);
  mkdirSync(bin);
  for (const [name, version] of Object.entries({ ...PROVISIONED, ...tools })) {
    if (version !== null) stub(bin, name, `echo '${version}'`);
  }
  stub(bin, "rustc", `echo '${wasmTarget ? bin.replaceAll("\\", "/") : "/nonexistent"}'`);
  // The scripts themselves need `dirname` and `cat` before and during the checks.
  stub(bin, "dirname", 'echo "${1%/*}"');
  stub(bin, "cat", 'while IFS= read -r line; do echo "$line"; done');
  return spawnSync(bash, [`scripts/${script}`, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { PATH: bin, ...env },
  });
}

const doctor = (...args: Parameters<typeof run> extends [string, ...infer R] ? R : never) => run("doctor.sh", ...args);

// Each case spawns about a dozen processes, which is slow on Windows.
vi.setConfig({ testTimeout: 60_000 });

describe("scripts/doctor.sh", () => {
  it("exits 0 when every tool is present at its minimum version", () => {
    const res = doctor([]);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^stellar +>= 25\.2 +25\.2\.0 +OK$/m);
    expect(res.stdout).toMatch(/^wasm32v1-none target +installed +installed +OK$/m);
  });

  it.each(["node", "pnpm", "stellar", "cargo", "python3", "openssl", "curl"])(
    "exits 1 with a hint when %s is missing",
    (tool) => {
      const res = doctor([], { [tool]: null });
      expect(res.status).toBe(1);
      expect(res.stdout).toMatch(new RegExp(`^${tool} .*MISSING$`, "m"));
      expect(res.stderr).toContain(`  - ${tool}: `);
      expect(res.stderr).toContain("1 check(s) failed");
    },
  );

  it.each([
    ["node", "v22.11.0"],
    ["node", "v9.99.0"],
    ["pnpm", "8.15.9"],
    ["stellar", "stellar 25.1.0 (abc1234)"],
    ["python3", "Python 3.8.18"],
  ])("rejects %s at %s", (tool, version) => {
    const res = doctor([], { [tool]: version });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(new RegExp(`^${tool} .*TOO OLD$`, "m"));
  });

  it.each([
    ["node", "v24.0.0"],
    ["stellar", "stellar 25.10.0 (abc1234)"],
    ["stellar", "stellar 28.1.0 (abc1234)"],
    ["python3", "Python 3.13.1"],
  ])("accepts %s at %s", (tool, version) => {
    expect(doctor([], { [tool]: version }).status).toBe(0);
  });

  it("treats a tool that prints no version as missing", () => {
    const res = doctor([], { python3: "Python was not found" });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/^python3 .*MISSING$/m);
  });

  it("reports a missing wasm32v1-none target", () => {
    const res = doctor([], {}, { wasmTarget: false });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("rustup target add wasm32v1-none");
  });

  it("accepts podman in place of docker, and fails with neither", () => {
    expect(doctor([], { docker: null, podman: "podman version 5.0.0" }).stdout).toContain("OK (podman)");
    const res = doctor([], { docker: null });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/^docker or podman .*MISSING$/m);
  });

  it("only checks what the --for scope needs", () => {
    const none = Object.fromEntries(Object.keys(PROVISIONED).map((tool) => [tool, null]));
    const only = (...tools: string[]) => ({
      ...none,
      ...Object.fromEntries(tools.map((tool) => [tool, PROVISIONED[tool]!])),
    });
    expect(doctor(["--for", "deploy"], only("stellar", "cargo", "python3")).status).toBe(0);
    expect(doctor(["--for", "mainnet"], only("stellar", "cargo", "python3", "curl")).status).toBe(0);
    expect(
      doctor(["--for", "dev"], only("node", "pnpm", "stellar", "openssl", "docker"), { wasmTarget: false }).status,
    ).toBe(0);
  });

  it("exits 2 on bad usage", () => {
    expect(doctor(["--for"]).status).toBe(2);
    expect(doctor(["--for", "prod"]).status).toBe(2);
    expect(doctor(["--wat"]).status).toBe(2);
  });
});

describe("scripts that run the doctor first", () => {
  // Every tool is a stub, so nothing here can reach a network even if a check were skipped.
  it.each([
    ["deploy.sh", "deploy", "Building contracts", {}],
    ["dev-setup.sh", "dev", "not found - run scripts/deploy.sh", {}],
    ["deploy-mainnet-prices.sh", "mainnet", "Building contracts", { CONFIRM_MAINNET: "deploy-prices" }],
  ])("%s stops before doing anything", (script, scope, nextStep, env) => {
    const res = run(script, [], { stellar: "stellar 25.1.0 (abc1234)" }, { env });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`Then re-run scripts/doctor.sh --for ${scope}.`);
    expect(res.stdout + res.stderr).not.toContain(nextStep);
  });
});
