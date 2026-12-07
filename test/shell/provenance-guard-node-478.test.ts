// bob#478 stage 1: a set HTTP_PROXY, HTTPS_PROXY or ALL_PROXY (upper or lower
// case) refuses a private session's request under NODE too, with zero
// transport calls. The harness runs the BUILT guard (dist/, as `bun run test`
// builds it) in a `node` child, as test/capabilities/web/fetch-core-node.test.ts
// does. Only the guard's refusal is asserted: neither runtime's own fetch
// behaviour is.

import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HARNESS = fileURLToPath(
  new URL("../fixtures/provenance-guard/proxy-harness.mjs", import.meta.url),
);
const DIST_GUARD = fileURLToPath(new URL("../../dist/shell/provenance-guard.js", import.meta.url));
const HARNESS_TIMEOUT_MS = 60_000;

function runHarness(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const name of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ]) {
      delete env[name];
    }
    const child = spawn("node", [HARNESS, DIST_GUARD], { stdio: ["ignore", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), HARNESS_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test(
  "under node: each proxy variable refuses every request verb with zero transport calls; with none set the request is sent",
  async () => {
    const { code, stdout, stderr } = await runHarness();
    expect(code, stderr).toBe(0);
    const report = JSON.parse(stdout.trim()) as {
      runtime: string;
      control: { outcomes: string[]; transport: number };
      cases: Record<string, { outcomes: string[]; transport: number }>;
    };
    expect(report.runtime).toMatch(/^node v/);
    expect(report.control).toEqual({
      outcomes: ["sent", "sent", "sent", "sent", "sent"],
      transport: 5,
    });
    expect(Object.keys(report.cases).sort()).toEqual(
      ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "all_proxy", "http_proxy", "https_proxy"].sort(),
    );
    for (const [name, result] of Object.entries(report.cases)) {
      expect(result, name).toEqual({
        outcomes: ["refused", "refused", "refused", "refused", "refused"],
        transport: 0,
      });
    }
  },
  HARNESS_TIMEOUT_MS + 10_000,
);
