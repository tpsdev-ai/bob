// stage-package.mjs builds the tarball bob publishes: the built output with
// its production dependencies inside it, installed with Bun from this
// repository's bun.lock. This test uses a loopback registry and a fixture
// lockfile: the registry offers a newer version inside the declared range, and
// the staged package must carry the one the lock names.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stagePackage } from "../scripts/stage-package.mjs";

const DEP = "fixture-dep";
const LOCKED = "1.0.0";
const NEWER = "1.1.0";
const RANGE = "^1.0.0";

function makeDepTarball(
  root: string,
  version: string,
  name = DEP,
  scripts: Record<string, string> = {},
) {
  const work = join(root, `${name}-${version}`);
  const pkg = join(work, "package");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    `${JSON.stringify(
      { name, version, ...(Object.keys(scripts).length ? { scripts } : {}) },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(pkg, "index.js"), "module.exports = 1;\n");
  const tarball = join(work, "dep.tgz");
  const tar = spawnSync("tar", ["czf", tarball, "-C", work, "package"], { encoding: "utf8" });
  expect(tar.status).toBe(0);
  const bytes = readFileSync(tarball);
  return { bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
}

type Package = { bytes: Buffer; integrity: string };

async function startRegistry(packages: Record<string, Record<string, Package>>) {
  let base = "";
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    const parts = url.split("/").filter(Boolean);
    const versions = packages[parts[0] ?? ""];
    if (parts.length === 1 && versions) {
      const latest = parts[0] === DEP ? NEWER : Object.keys(versions)[0];
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          name: parts[0],
          "dist-tags": { latest },
          versions: Object.fromEntries(
            Object.entries(versions).map(([version, pkg]) => [
              version,
              {
                name: parts[0],
                version,
                dist: {
                  tarball: `${base}/${parts[0]}/-/${parts[0]}-${version}.tgz`,
                  integrity: pkg.integrity,
                },
              },
            ]),
          ),
          time: Object.fromEntries(
            Object.keys(versions).map((version) => [version, "2020-01-01T00:00:00.000Z"]),
          ),
        }),
      );
      return;
    }
    if (parts.length === 3 && parts[1] === "-" && versions) {
      const version = parts[2].slice(parts[0].length + 1, -".tgz".length);
      const pkg = versions[version];
      if (pkg) {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(pkg.bytes);
        return;
      }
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

function makeRepo(
  root: string,
  locked: { integrity: string },
  base: string,
  options: { files?: boolean; scripts?: Record<string, string> } = {},
) {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "dist"), { recursive: true });
  writeFileSync(join(repo, "dist", "cli.js"), "export const cli = 1;\n");
  writeFileSync(join(repo, "dist", "build-info.json"), '{"version":"1.0.0"}\n');
  const dependencies = { [DEP]: RANGE };
  const overrides = { [DEP]: RANGE };
  writeFileSync(
    join(repo, "package.json"),
    `${JSON.stringify(
      {
        name: "fixture-stage",
        version: "1.0.0",
        ...(options.files === false ? {} : { files: ["dist"] }),
        dependencies,
        devDependencies: { "fixture-dev": "9.9.9" },
        overrides,
        scripts: { build: "exit 1", ...options.scripts },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(repo, "bun.lock"),
    `${JSON.stringify(
      {
        lockfileVersion: 1,
        configVersion: 1,
        workspaces: {
          "": { name: "fixture-stage", dependencies, devDependencies: { "fixture-dev": "9.9.9" } },
        },
        overrides,
        packages: {
          [DEP]: [
            `${DEP}@${LOCKED}`,
            `${base}/${DEP}/-/${DEP}-${LOCKED}.tgz`,
            {},
            locked.integrity,
          ],
          "fixture-dev": [`fixture-dev@9.9.9`, "", {}, "sha512-unused"],
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(repo, "bunfig.toml"),
    `[install]\nregistry = "${base}/"\nminimumReleaseAge = 604800\n`,
  );
  return repo;
}

function manifestIn(tarball: string) {
  return JSON.parse(
    spawnSync("tar", ["-xzOf", tarball, "package/package.json"], { encoding: "utf8" }).stdout,
  );
}

async function withFixture(
  fn: (ctx: { repo: string; outDir: string; root: string }) => Promise<void>,
  variant: {
    depScripts?: (root: string) => Record<string, string>;
    repoSettings?: (root: string) => { files?: boolean; scripts?: Record<string, string> };
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "bob-stage-test-"));
  const locked = makeDepTarball(root, LOCKED, DEP, variant.depScripts?.(root));
  const newer = makeDepTarball(root, NEWER);
  const dev = makeDepTarball(root, "9.9.9", "fixture-dev");
  const registry = await startRegistry({
    [DEP]: { [LOCKED]: locked, [NEWER]: newer },
    "fixture-dev": { "9.9.9": dev },
  });
  try {
    await fn({
      repo: makeRepo(root, locked, registry.url, variant.repoSettings?.(root)),
      outDir: join(root, "out"),
      root,
    });
  } finally {
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("the staged dependency is the lock's version, not the registry's newer one", async () => {
  await withFixture(async ({ repo, outDir }) => {
    const tarball = await stagePackage({ outDir, repo });
    const listing = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" }).stdout;
    expect(listing).toContain(`package/node_modules/${DEP}/package.json`);
    const packed = spawnSync(
      "tar",
      ["-xzOf", tarball, `package/node_modules/${DEP}/package.json`],
      { encoding: "utf8" },
    ).stdout;
    expect(JSON.parse(packed).version).toBe(LOCKED);
  });
}, 180_000);

test("the staged manifest bundles every dependency and drops devDependencies and scripts", async () => {
  await withFixture(async ({ repo, outDir }) => {
    const before = readFileSync(join(repo, "package.json"));
    const tarball = await stagePackage({ outDir, repo });
    expect(readFileSync(join(repo, "package.json")).equals(before)).toBe(true);

    const manifest = manifestIn(tarball);
    expect(manifest.bundleDependencies).toEqual([DEP]);
    expect(manifest.devDependencies).toBeUndefined();
    expect(manifest.scripts).toBeUndefined();
    expect(manifest.dependencies).toEqual({ [DEP]: RANGE });
    expect(manifest.overrides).toEqual({ [DEP]: RANGE });
  });
}, 180_000);

test("no install or prepack script runs, and no lock or bunfig reaches the tarball", async () => {
  await withFixture(
    async ({ repo, outDir, root }) => {
      const depMarker = join(root, "dep-install.marker");
      const packMarker = join(root, "repo-prepack.marker");
      // Bun runs a dependency's install script only when the installing
      // package trusts it, so the marker is proof only with this declaration.
      const manifestPath = join(repo, "package.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      writeFileSync(
        manifestPath,
        `${JSON.stringify({ ...manifest, trustedDependencies: [DEP] }, null, 2)}\n`,
      );
      const tarball = await stagePackage({ outDir, repo });
      expect(existsSync(depMarker)).toBe(false);
      expect(existsSync(packMarker)).toBe(false);
      const listing = spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" }).stdout;
      expect(listing).toContain(`package/node_modules/${DEP}/package.json`);
      expect(listing).not.toContain("package/bun.lock");
      expect(listing).not.toContain("package/bunfig.toml");
      expect(listing).not.toContain("package/node_modules/fixture-dev/package.json");
    },
    {
      depScripts: (root) => ({
        install: `echo ran > ${JSON.stringify(join(root, "dep-install.marker"))}`,
      }),
      repoSettings: (root) => ({
        files: false,
        scripts: { prepack: `echo ran > ${JSON.stringify(join(root, "repo-prepack.marker"))}` },
      }),
    },
  );
}, 180_000);
