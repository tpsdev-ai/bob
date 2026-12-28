// stage-package.mjs builds the tarball bob publishes: the built output with
// its production dependencies inside it, resolved from the registry under this
// repository's `overrides`. This test uses a loopback registry, so it makes no
// external request; npm itself writes the lock and installs the tree.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stagePackage } from "../scripts/stage-package.mjs";

const DEP = { name: "fixture-dep", version: "1.0.0", published: "2020-01-01T00:00:00.000Z" };

function makeDepTarball(root: string) {
  const work = join(root, "dep");
  const pkg = join(work, "package");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    `${JSON.stringify({ name: DEP.name, version: DEP.version }, null, 2)}\n`,
  );
  writeFileSync(join(pkg, "index.js"), "module.exports = 1;\n");
  const tarball = join(root, "dep.tgz");
  const tar = spawnSync("tar", ["czf", tarball, "-C", work, "package"], { encoding: "utf8" });
  expect(tar.status).toBe(0);
  const bytes = readFileSync(tarball);
  return { bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
}

async function startRegistry(dep: { bytes: Buffer; integrity: string }) {
  let base = "";
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    if (url === `/${DEP.name}`) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          name: DEP.name,
          "dist-tags": { latest: DEP.version },
          versions: {
            [DEP.version]: {
              name: DEP.name,
              version: DEP.version,
              dist: {
                tarball: `${base}/${DEP.name}/-/${DEP.name}-${DEP.version}.tgz`,
                integrity: dep.integrity,
              },
            },
          },
          time: { [DEP.version]: DEP.published },
        }),
      );
      return;
    }
    if (url === `/${DEP.name}/-/${DEP.name}-${DEP.version}.tgz`) {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(dep.bytes);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("registry has no port");
  base = `http://127.0.0.1:${address.port}`;
  return {
    url: base,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function makeRepo(root: string) {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "dist"), { recursive: true });
  writeFileSync(join(repo, "dist", "cli.js"), "export const cli = 1;\n");
  writeFileSync(join(repo, "dist", "build-info.json"), '{"version":"1.0.0"}\n');
  writeFileSync(
    join(repo, "package.json"),
    `${JSON.stringify(
      {
        name: "fixture-stage",
        version: "1.0.0",
        files: ["dist"],
        dependencies: { [DEP.name]: DEP.version },
        devDependencies: { "fixture-dev": "9.9.9" },
        overrides: { [DEP.name]: DEP.version },
        scripts: { build: "exit 1" },
      },
      null,
      2,
    )}\n`,
  );
  return repo;
}

test("bundleDependencies is absent while the dependencies are installed", async () => {
  const root = mkdtempSync(join(tmpdir(), "bob-stage-order-"));
  const dep = makeDepTarball(root);
  const registry = await startRegistry(dep);
  try {
    const repo = makeRepo(root);
    const realNpm = spawnSync("which", ["npm"], { encoding: "utf8" }).stdout.trim();
    expect(realNpm).toMatch(/npm$/);
    const log = join(root, "installs.log");
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "npm"),
      [
        "#!/bin/sh",
        'if [ "$1" = "install" ]; then',
        "  if grep -q '\"bundleDependencies\"' package.json; then",
        '    echo yes >> "$BOB_STAGE_LOG"',
        "  else",
        '    echo no >> "$BOB_STAGE_LOG"',
        "  fi",
        "fi",
        `exec ${JSON.stringify(realNpm)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    const previousLog = process.env.BOB_STAGE_LOG;
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    process.env.BOB_STAGE_LOG = log;
    let tarball: string;
    try {
      tarball = await stagePackage({ outDir: join(root, "out"), repo, registry: registry.url });
    } finally {
      process.env.PATH = previousPath;
      if (previousLog === undefined) delete process.env.BOB_STAGE_LOG;
      else process.env.BOB_STAGE_LOG = previousLog;
    }

    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["no", "no"]);
    const manifest = JSON.parse(
      spawnSync("tar", ["-xzOf", tarball, "package/package.json"], { encoding: "utf8" }).stdout,
    );
    expect(manifest.bundleDependencies).toEqual([DEP.name]);
  } finally {
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);

test("the staged manifest bundles every dependency and drops devDependencies and scripts", async () => {
  const root = mkdtempSync(join(tmpdir(), "bob-stage-test-"));
  const dep = makeDepTarball(root);
  const registry = await startRegistry(dep);
  try {
    const repo = makeRepo(root);
    const before = readFileSync(join(repo, "package.json"));
    const outDir = join(root, "out");
    const tarball = await stagePackage({
      outDir,
      repo,
      registry: registry.url,
      fetchImpl: fetch,
    });

    expect(readFileSync(join(repo, "package.json")).equals(before)).toBe(true);

    const manifest = JSON.parse(
      spawnSync("tar", ["-xzOf", tarball, "package/package.json"], {
        encoding: "utf8",
      }).stdout,
    );
    expect(manifest.bundleDependencies).toEqual([DEP.name]);
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.scripts).toBeUndefined();
    expect(manifest.overrides).toEqual({ [DEP.name]: DEP.version });

    const listing = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" }).stdout;
    expect(listing).toContain(`package/node_modules/${DEP.name}/package.json`);
  } finally {
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
