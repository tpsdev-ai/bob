// bob#478 stage 2: a set HTTP_PROXY, HTTPS_PROXY or ALL_PROXY (upper or lower
// case) refuses every Google request under NODE too, before the fetch is
// called, with NO_PROXY set as well. The harness runs the BUILT transport
// (dist/, as `bun run test` builds it) in a `node` child, as
// provenance-guard-node-478.test.ts does for the model guard.

import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HARNESS = fileURLToPath(
  new URL("../fixtures/google-broker/transport-proxy-harness.mjs", import.meta.url),
);
const DIST_TRANSPORT = fileURLToPath(
  new URL("../../dist/shell/google-broker/transport.js", import.meta.url),
);
const HARNESS_TIMEOUT_MS = 60_000;
const NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

function runHarness(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const name of [...NAMES, "NO_PROXY", "no_proxy"]) delete env[name];
    const child = spawn("node", [HARNESS, DIST_TRANSPORT], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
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
  "under node: each proxy variable refuses the broker transport and a token POST with zero fetch calls; with none set both are sent",
  async () => {
    const { code, stdout, stderr } = await runHarness();
    expect(code, stderr).toBe(0);
    const report = JSON.parse(stdout.trim()) as {
      runtime: string;
      control: { outcomes: string[]; fetches: number };
      cases: Record<string, { outcomes: string[]; fetches: number }>;
    };
    expect(report.runtime).toMatch(/^node v/);
    expect(report.control).toEqual({ outcomes: ["sent", "sent"], fetches: 2 });
    expect(Object.keys(report.cases).sort()).toEqual([...NAMES].sort());
    for (const [name, result] of Object.entries(report.cases)) {
      expect(result, name).toEqual({ outcomes: ["refused", "refused"], fetches: 0 });
    }
  },
  HARNESS_TIMEOUT_MS + 10_000,
);
