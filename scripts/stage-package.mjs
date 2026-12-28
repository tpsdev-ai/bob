#!/usr/bin/env node
// scripts/stage-package.mjs
//
// Build the tarball bob publishes: the built output, plus its production
// dependencies inside the package.
//
// npm and Bun apply a dependency's `overrides` only when it is the root of the
// install. A consumer installing bob therefore resolves each dependency's own
// declared range, which is how a pinned package can still arrive at another
// version. `bundleDependencies` carries the dependencies in the tarball, so
// every installer takes the versions this repository pinned.
//
// The install happens in a scratch folder with an isolated HOME and npm cache
// and the release-age cutoff, and the versions it resolves are checked against
// their publish times before anything is packed. `bundleDependencies` is set
// only AFTER that install: with the field already set, npm install here did
// not finish.
//
// Usage: node scripts/stage-package.mjs <out-dir>
//   Prints the path of the tarball as its last line. The repository's own
//   package.json is never written.

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPackEnv } from "./pack-env.mjs";
import { assertLockReleaseAge } from "./verify-pack-install.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REGISTRY = "https://registry.npmjs.org";

const COMMAND_TIMEOUT_MS = 600_000;

// Async on purpose: a test can serve the registry from this same process, and
// a synchronous child would block the event loop that answers its requests.
function run(command, args, { cwd, env }) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, COMMAND_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ code: null, stdout, stderr: error.message, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut });
    });
  });
}

async function runOk(command, args, opts) {
  const result = await run(command, args, opts);
  if (result.code !== 0) {
    const output = (result.stderr || result.stdout).trim();
    const error = new Error(
      `${command} ${args[0]} failed${result.timedOut ? " (timed out)" : ""}: ${output || `exit ${result.code}`}`,
    );
    error.name = "StagePackageFailed";
    throw error;
  }
  return result.stdout;
}

function lastLine(stdout) {
  const lines = stdout.trim().split("\n").filter(Boolean);
  return lines[lines.length - 1];
}

/**
 * Pack bob, install its production dependencies from the registry into the
 * unpacked package with this repository's `overrides`, then pack that folder
 * with `bundleDependencies` set. Returns the tarball path under `outDir`.
 */
export async function stagePackage({
  outDir,
  repo = REPO,
  now = Date.now(),
  registry = DEFAULT_REGISTRY,
  fetchImpl = globalThis.fetch,
}) {
  for (const artifact of ["dist/cli.js", "dist/build-info.json"]) {
    if (!existsSync(join(repo, artifact))) {
      throw new Error(`run \`bun run build\` first: ${artifact} is missing`);
    }
  }
  const root = mkdtempSync(join(tmpdir(), "bob-stage-package-"));
  try {
    const { env, cutoff } = createPackEnv(root, { now });
    const registryArgs = registry === DEFAULT_REGISTRY ? [] : ["--registry", registry];

    const packed = await runOk(
      "npm",
      ["pack", "--ignore-scripts", "--silent", "--pack-destination", root],
      { cwd: repo, env },
    );
    const firstPack = join(root, lastLine(packed));
    const staging = join(root, "staging");
    mkdirSync(staging);
    await runOk("tar", ["xzf", firstPack, "-C", staging], { cwd: root, env });

    const packageDir = join(staging, "package");
    const manifestPath = join(packageDir, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    delete manifest.devDependencies;
    delete manifest.scripts;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const installArgs = ["--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"];
    console.log(`stage-package: resolving dependencies (release-age cutoff ${cutoff})`);
    await runOk("npm", ["install", "--package-lock-only", ...installArgs, ...registryArgs], {
      cwd: packageDir,
      env,
    });
    const lock = JSON.parse(readFileSync(join(packageDir, "package-lock.json"), "utf8"));
    const checked = await assertLockReleaseAge({
      lock,
      installDir: packageDir,
      registry,
      now,
      fetchImpl,
    });
    console.log(`stage-package: ${checked} registry version(s) verified`);
    await runOk("npm", ["install", ...installArgs, ...registryArgs], { cwd: packageDir, env });

    manifest.bundleDependencies = Object.keys(manifest.dependencies ?? {});
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    rmSync(join(packageDir, "package-lock.json"), { force: true });
    rmSync(join(packageDir, "node_modules", ".package-lock.json"), { force: true });

    mkdirSync(outDir, { recursive: true });
    const staged = await runOk(
      "npm",
      ["pack", "--ignore-scripts", "--silent", "--pack-destination", outDir],
      { cwd: packageDir, env },
    );
    return join(outDir, lastLine(staged));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const invoked = process.argv[1];
if (invoked && realpathSync(resolve(invoked)) === realpathSync(fileURLToPath(import.meta.url))) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error("usage: node scripts/stage-package.mjs <out-dir>");
    process.exit(2);
  }
  try {
    const tarball = await stagePackage({ outDir: resolve(outDir) });
    console.log(tarball);
  } catch (err) {
    console.error(`stage-package: ${err.name}: ${err.message}`);
    process.exit(1);
  }
}
