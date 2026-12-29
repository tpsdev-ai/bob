#!/usr/bin/env node
// scripts/stage-package.mjs
//
// Build the tarball bob publishes: the built output, plus its production
// dependencies inside the package.
//
// npm and Bun apply a dependency's `overrides` only when it is the root of the
// install. A consumer installing bob therefore resolves each dependency's own
// declared range, which is how a pinned package can still arrive at another
// version. `bundleDependencies` carries the dependencies in the tarball, in the
// versions that this repository's lock and `overrides` selected.
//
// Those versions come from this repository's `bun.lock`: the unpacked package
// is installed with Bun from that lockfile, so the tarball carries exactly the
// versions the repository builds and tests with, never a newer one that the
// registry resolves on the day of the release. The age check in
// scripts/check-lockfile-release-age.mjs covers every registry version in
// bun.lock except the names in bunfig.toml's `minimumReleaseAgeExcludes`;
// scripts/verify-pack-install.mjs applies no exclusions to the packed install.
//
// Usage: node scripts/stage-package.mjs <out-dir>
//   Prints the path of the tarball as its last line. The repository's own
//   package.json is never written.

import { spawn } from "node:child_process";
import {
  copyFileSync,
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

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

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
 * Pack bob, install its production dependencies into the unpacked package
 * with Bun from this repository's `bun.lock`, then pack that folder with
 * `bundleDependencies` set. Returns the tarball path under `outDir`.
 */
export async function stagePackage({ outDir, repo = REPO }) {
  for (const artifact of ["dist/cli.js", "dist/build-info.json"]) {
    if (!existsSync(join(repo, artifact))) {
      throw new Error(`run \`bun run build\` first: ${artifact} is missing`);
    }
  }
  const root = mkdtempSync(join(tmpdir(), "bob-stage-package-"));
  try {
    const { env } = createPackEnv(root);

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
    for (const name of ["bun.lock", "bunfig.toml"]) {
      copyFileSync(join(repo, name), join(packageDir, name));
    }

    // The package.json stays as packed for this install: a frozen install
    // compares the package.json with the whole lockfile, devDependencies
    // included. `copyfile` keeps every installed file its own inode: Bun's hard
    // links (its default on Linux) become tar hard-link entries in the packed
    // tarball, and for a bundled copy whose package.json is one of them npm
    // records no version at all.
    console.log("stage-package: installing dependencies from bun.lock");
    await runOk(
      "bun",
      [
        "install",
        "--frozen-lockfile",
        "--production",
        "--ignore-scripts",
        "--linker",
        "hoisted",
        "--backend",
        "copyfile",
      ],
      { cwd: packageDir, env },
    );

    const manifestPath = join(packageDir, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    delete manifest.devDependencies;
    delete manifest.scripts;
    manifest.bundleDependencies = Object.keys(manifest.dependencies ?? {});
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    for (const name of ["bun.lock", "bunfig.toml"]) {
      rmSync(join(packageDir, name), { force: true });
    }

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
