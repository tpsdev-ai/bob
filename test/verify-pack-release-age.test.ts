// verify-pack installs a packed tarball with npm, which reads neither bun.lock
// nor bunfig.toml. npm's `before` config is not fail-closed: it accepts a version
// with no publish time. `installVerifiedTarball` therefore verifies every resolved
// registry version in the lock against its publish time before the install, and
// refuses inherited npm config that could relax the cutoff. A refused version
// is named in that error.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  inheritedNpmSettings,
  isResolutionFailure,
  RELEASE_AGE_MS,
  releaseAgeCutoff,
  releaseAgeInstallEnv,
} from "../scripts/release-age-env.mjs";
import { installVerifiedTarball } from "../scripts/verify-pack-install.mjs";

const VERIFY_PACK = join(import.meta.dir, "..", "scripts", "verify-pack.mjs");
const NOW = Date.parse("2026-11-05T16:23:34.927Z");
const CUTOFF = "2026-10-29T16:23:34.927Z";

type Fixture = { name: string; version: string; published?: string };
type Registry = { url: string; requests: string[]; close: () => Promise<void> };

function makeTarball(
  root: string,
  dir: string,
  pkg: Record<string, unknown>,
  files: Record<string, string> = {},
) {
  const work = join(root, dir);
  const packageDir = join(work, "package");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  writeFileSync(join(packageDir, "index.js"), "module.exports = 1;\n");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(packageDir, name)), { recursive: true });
    writeFileSync(join(packageDir, name), content);
  }
  const tarball = join(root, `${dir}.tgz`);
  const tar = spawnSync("tar", ["czf", tarball, "-C", work, "package"], { encoding: "utf8" });
  expect(tar.status).toBe(0);
  const bytes = readFileSync(tarball);
  return {
    tarball,
    bytes,
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  };
}

async function startRegistry(
  fixtures: Fixture[],
  tarballs: Map<string, { bytes: Buffer; integrity: string }>,
): Promise<Registry> {
  const requests: string[] = [];
  const byName = new Map<string, Fixture[]>();
  const tarballRoutes = new Map<string, string>();
  for (const fixture of fixtures) {
    const list = byName.get(fixture.name) ?? [];
    list.push(fixture);
    byName.set(fixture.name, list);
    tarballRoutes.set(
      `/${fixture.name}/-/${fixture.name}-${fixture.version}.tgz`,
      `${fixture.name}@${fixture.version}`,
    );
  }
  let base = "";
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    requests.push(url);
    const versions = byName.get(url.slice(1));
    if (versions) {
      const entries = versions.map((fixture) => {
        const tarball = tarballs.get(`${fixture.name}@${fixture.version}`);
        if (!tarball) throw new Error(`no tarball fixture for ${fixture.name}@${fixture.version}`);
        return [fixture.version, fixture, tarball] as const;
      });
      const body = {
        name: versions[0].name,
        "dist-tags": { latest: versions[versions.length - 1].version },
        versions: Object.fromEntries(
          entries.map(([version, fixture, tarball]) => [
            version,
            {
              name: fixture.name,
              version,
              dist: {
                tarball: `${base}/${fixture.name}/-/${fixture.name}-${version}.tgz`,
                integrity: tarball.integrity,
              },
            },
          ]),
        ),
        time: Object.fromEntries(
          versions
            .filter((fixture) => fixture.published !== undefined)
            .map((fixture) => [fixture.version, fixture.published]),
        ),
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
      return;
    }
    const tarballFixture = tarballRoutes.get(url);
    if (tarballFixture) {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(tarballs.get(tarballFixture)?.bytes);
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
  if (!address || typeof address === "string") throw new Error("HTTP server has no port");
  base = `http://127.0.0.1:${address.port}`;
  return {
    url: base,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function baseEnv(root: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^npm_config_/i.test(key)) continue;
    env[key] = value;
  }
  env.HOME = join(root, "home");
  mkdirSync(env.HOME, { recursive: true });
  return env;
}

function configPaths(root: string) {
  const userconfig = join(root, "user.npmrc");
  const globalconfig = join(root, "global.npmrc");
  writeFileSync(userconfig, "");
  writeFileSync(globalconfig, "");
  return { userconfig, globalconfig };
}

function installEnv(root: string) {
  const { userconfig, globalconfig } = configPaths(root);
  return releaseAgeInstallEnv(baseEnv(root), NOW, {
    npm_config_cache: join(root, "cache"),
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
  });
}

function appFixture(root: string, dependency: string) {
  return makeTarball(
    root,
    "app",
    {
      name: "app-fixture",
      version: "1.0.0",
      dependencies: { [dependency]: "1.0.0" },
      scripts: { install: "node install.cjs" },
    },
    {
      "install.cjs":
        'require("node:fs").writeFileSync(process.env.BOB_AGE_MARKER, "install script ran");\n',
    },
  );
}

function newInstallDir(root: string) {
  const installDir = join(root, "install");
  mkdirSync(installDir, { recursive: true });
  writeFileSync(
    join(installDir, "package.json"),
    `${JSON.stringify({ name: "pack-probe", version: "0.0.0", private: true })}\n`,
  );
  return installDir;
}

async function runInstall(
  root: string,
  fixture: Fixture,
  options: { env?: Record<string, string>; tarball?: ReturnType<typeof makeTarball> } = {},
) {
  const tarball = options.tarball ?? appFixture(root, fixture.name);
  const tarballs = new Map([
    [`${fixture.name}@${fixture.version}`, { bytes: tarball.bytes, integrity: tarball.integrity }],
  ]);
  const registry = await startRegistry([fixture], tarballs);
  const installDir = newInstallDir(root);
  const marker = join(root, "install-script.marker");
  const env = options.env ?? installEnv(root);
  env.BOB_AGE_MARKER = marker;
  try {
    const result = await installVerifiedTarball({
      tarball: tarball.tarball,
      installDir,
      env,
      now: NOW,
      registry: registry.url,
      timeoutMs: 5_000,
    });
    return { result, installDir, marker, registry, error: undefined };
  } catch (error) {
    return { result: undefined, installDir, marker, registry, error };
  } finally {
    await registry.close();
  }
}

test("the cutoff is exactly 7 days before the supplied NOW", () => {
  expect(RELEASE_AGE_MS).toBe(7 * 24 * 60 * 60 * 1000);
  expect(releaseAgeCutoff(NOW)).toBe(CUTOFF);
});

test("the install environment sets the cutoff and controlled npm_config_* settings", () => {
  const base = { HOME: "/tmp/host-a-home", npm_config_cache: "/tmp/inherited-cache" };
  const env = releaseAgeInstallEnv(base, NOW, { npm_config_cache: "/tmp/scratch-cache" });
  expect(env.npm_config_before).toBe(CUTOFF);
  expect(env.HOME).toBe(base.HOME);
  expect(env.npm_config_cache).toBe("/tmp/scratch-cache");
  expect(base).not.toHaveProperty("npm_config_before");
});

test.each([
  [{ npm_config_min_release_age_exclude: "lib" }, ["npm_config_min_release_age_exclude"]],
  [{ NPM_CONFIG_BEFORE: "2030-01-01T00:00:00.000Z" }, ["NPM_CONFIG_BEFORE"]],
  [{ npm_config_registry: "https://registry.example.test" }, ["npm_config_registry"]],
  [{ npm_config_cache: "/tmp/cache" }, []],
  [{ HOME: "/tmp/home" }, []],
])("inherited npm config is classified: %j", (env, expected) => {
  expect(inheritedNpmSettings(env)).toEqual(expected);
});

test("an inherited exclusion is refused before npm runs", () => {
  expect(() =>
    releaseAgeInstallEnv({ HOME: "/tmp/host-a-home", npm_config_min_release_age_exclude: "lib" }),
  ).toThrow(/npm_config_min_release_age_exclude/);
});

test("verify-pack source names the environment and install helpers and prints a cutoff label", () => {
  const source = readFileSync(VERIFY_PACK, "utf8");
  expect(source).toContain("createPackEnv(");
  expect(source).toContain("installVerifiedTarball(");
  expect(source).toContain("release-age cutoff:");
});

test.each([
  ["npm error code ETARGET", true],
  ["npm error notarget No matching version found for host-a-lib@^2.0.0", true],
  ["npm error code ENOVERSIONS No versions available for host-a-lib", true],
  ["npm error code E404", false],
  ["", false],
])("classifies npm output: %s", (output, expected) => {
  expect(isResolutionFailure(output)).toBe(expected);
});

test("an old version installs, and its install script runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-age-old-"));
  try {
    const { result, installDir, marker, error } = await runInstall(root, {
      name: "fixture-old-lib",
      version: "1.0.0",
      published: "2020-01-01T00:00:00.000Z",
    });
    expect(error).toBeUndefined();
    expect(result?.checked).toBe(1);
    expect(existsSync(join(installDir, "node_modules", "fixture-old-lib", "package.json"))).toBe(
      true,
    );
    expect(existsSync(marker)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("a young version is refused and no install script runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-age-young-"));
  try {
    const { installDir, marker, error } = await runInstall(root, {
      name: "fixture-young-lib",
      version: "1.0.0",
      published: new Date(NOW - 60 * 60 * 1000).toISOString(),
    });
    expect(error).toBeDefined();
    expect(String((error as Error).message)).toMatch(/release-age cutoff|fixture-young-lib/);
    expect(existsSync(join(installDir, "node_modules", "fixture-young-lib"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("a version with no publish time is refused and no install script runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-age-notime-"));
  try {
    const { installDir, marker, error } = await runInstall(root, {
      name: "fixture-notime-lib",
      version: "1.0.0",
    });
    expect((error as Error)?.name).toBe("ReleaseAgeRefused");
    expect(String((error as Error).message)).toContain("fixture-notime-lib@1.0.0");
    expect(String((error as Error).message)).toContain("no publish time");
    expect(existsSync(join(installDir, "node_modules", "fixture-notime-lib"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

/** Install a tarball that carries `carried`, the way verify-pack.mjs does. */
async function installBundle(
  registryPackages: Fixture[],
  carried: { version: string; dependencies?: Record<string, string> },
  { linked = false, env = {} }: { linked?: boolean; env?: Record<string, string> } = {},
) {
  const scratch = mkdtempSync(join(tmpdir(), "bob-pack-bundle-"));
  const root = join(scratch, "root");
  mkdirSync(join(scratch, "real"));
  if (linked) symlinkSync(join(scratch, "real"), root);
  else mkdirSync(root);
  const lib = makeTarball(root, "lib", { name: "fixture-lib", version: "1.0.0" });
  const app = makeTarball(
    root,
    "app",
    {
      name: "@tpsdev-ai/bob",
      version: "1.0.0",
      dependencies: { "fixture-lib": "^1.0.0" },
      bundleDependencies: ["fixture-lib"],
      scripts: { install: "node install.cjs" },
    },
    {
      "install.cjs": 'require("node:fs").writeFileSync(process.env.BOB_AGE_MARKER, "ran");\n',
      "node_modules/fixture-lib/package.json": JSON.stringify({ name: "fixture-lib", ...carried }),
    },
  );
  const registry = await startRegistry(
    registryPackages,
    new Map(registryPackages.map(({ name, version }) => [`${name}@${version}`, lib])),
  );
  const marker = join(root, "install-script.marker");
  try {
    const result = await installVerifiedTarball({
      tarball: app.tarball,
      installDir: newInstallDir(root),
      env: { ...installEnv(root), BOB_AGE_MARKER: marker, ...env },
      now: NOW,
      registry: registry.url,
      timeoutMs: 5_000,
      bundled: true,
    });
    return { result, error: undefined, scriptRan: existsSync(marker) };
  } catch (error) {
    return { result: undefined, error: error as Error, scriptRan: existsSync(marker) };
  } finally {
    await registry.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

const OLD = "2020-01-01T00:00:00.000Z";
const YOUNG = new Date(NOW - 60 * 60 * 1000).toISOString();

test("the complete bundle installs without running the fixture application's install hook", async () => {
  const { result, error, scriptRan } = await installBundle(
    [{ name: "fixture-lib", version: "1.0.0", published: OLD }],
    { version: "1.0.0" },
  );
  expect(error).toBeUndefined();
  expect(result?.checked).toBe(1);
  expect(scriptRan).toBe(false);
}, 120_000);

test("a young version inside the bundle is refused", async () => {
  const { error } = await installBundle(
    [{ name: "fixture-lib", version: "1.0.1", published: YOUNG }],
    { version: "1.0.1" },
  );
  expect(error?.name).toBe("ReleaseAgeRefused");
  expect(error?.message).toContain("fixture-lib@1.0.1");
}, 120_000);

test("the versions in the bundle are checked when the path of npm's cache has a link in it", async () => {
  const old = { name: "fixture-lib", version: "1.0.0", published: OLD };
  const { result } = await installBundle([old], { version: "1.0.0" }, { linked: true });
  expect(result?.checked).toBe(1);
  const young = { name: "fixture-lib", version: "1.0.1", published: YOUNG };
  const { error } = await installBundle([young], { version: "1.0.1" }, { linked: true });
  expect(error?.name).toBe("ReleaseAgeRefused");
}, 120_000);

/** Runs `installBundle` with a stand-in for npm: `install` is the shell command of its second call. */
async function installWithStandIn(
  second: object,
  install = 'mkdir -p node_modules/@tpsdev-ai/bob/node_modules/fixture-lib && echo \'{"name":"fixture-lib","version":"1.0.0"}\' > node_modules/@tpsdev-ai/bob/node_modules/fixture-lib/package.json && cp "$BOB_NPM/second.json" package-lock.json',
) {
  const bin = mkdtempSync(join(tmpdir(), "bob-pack-npm-"));
  const lib = "node_modules/@tpsdev-ai/bob/node_modules/fixture-lib";
  const lock = (more: object) =>
    JSON.stringify({ packages: { [lib]: { version: "1.0.0", inBundle: true }, ...more } });
  writeFileSync(join(bin, "first.json"), lock({}));
  writeFileSync(join(bin, "second.json"), lock(second));
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh
case "$*" in *--package-lock-only*) cp "$BOB_NPM/first.json" package-lock.json ;; *) ${install} ;; esac
`,
    { mode: 0o755 },
  );
  try {
    return await installBundle(
      [{ name: "fixture-lib", version: "1.0.0", published: OLD }],
      { version: "1.0.0" },
      { env: { PATH: `${bin}:${process.env.PATH}`, BOB_NPM: bin } },
    );
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test("the final lock is refused for a new version and a missing version", async () => {
  expect((await installWithStandIn({})).result?.checked).toBe(1);
  const { error } = await installWithStandIn({
    "node_modules/late": { version: "2.0.0", inBundle: true },
    "node_modules/unnamed": { inBundle: true },
  });
  expect(error?.name).toBe("ReleaseAgeUnchecked");
  expect(error?.message).toContain("late@2.0.0");
  expect(error?.message).toContain("unnamed: no name/version");
  expect(error?.message).not.toContain("fixture-lib");
}, 120_000);

test("a folder version that both locks leave out is refused", async () => {
  const lib = "node_modules/@tpsdev-ai/bob/node_modules/fixture-lib";
  const { error } = await installWithStandIn(
    {},
    `mkdir -p ${lib} && echo '{"name":"fixture-lib","version":"1.0.1"}' > ${lib}/package.json && cp "$BOB_NPM/second.json" package-lock.json`,
  );
  expect(error?.name).toBe("ReleaseAgeUnchecked");
  expect(error?.message).toContain(`${lib}: fixture-lib@1.0.1`);
}, 120_000);

/**
 * Installs a bundle with `fixture-parent@1.0.1` and `fixture-lib@1.0.0` side by side. The
 * parent carries `fixture-lib@1.0.1`; `nested` supplies that version's publication time. When
 * `notes` is true, a regular file named `@notes` sits beside the nested library.
 */
async function installNestedBundle({ notes, nested }: { notes: boolean; nested: string }) {
  const scratch = mkdtempSync(join(tmpdir(), "bob-pack-nested-"));
  const root = join(scratch, "root");
  mkdirSync(root);
  const parent = makeTarball(root, "parent", {
    name: "fixture-parent",
    version: "1.0.1",
    dependencies: { "fixture-lib": "*" },
  });
  const lib = makeTarball(root, "lib", { name: "fixture-lib", version: "1.0.0" });
  const nestedLib = makeTarball(root, "nested", { name: "fixture-lib", version: "1.0.1" });
  const app = makeTarball(
    root,
    "app",
    {
      name: "@tpsdev-ai/bob",
      version: "1.0.0",
      dependencies: { "fixture-parent": "^1.0.0" },
      bundleDependencies: ["fixture-parent", "fixture-lib"],
    },
    {
      "node_modules/fixture-lib/package.json": JSON.stringify({
        name: "fixture-lib",
        version: "1.0.0",
      }),
      "node_modules/fixture-parent/package.json": JSON.stringify({
        name: "fixture-parent",
        version: "1.0.1",
        dependencies: { "fixture-lib": "*" },
      }),
      "node_modules/fixture-parent/node_modules/fixture-lib/package.json": JSON.stringify({
        name: "fixture-lib",
        version: "1.0.1",
      }),
      ...(notes ? { "node_modules/fixture-parent/node_modules/@notes": "not a package\n" } : {}),
    },
  );
  const registry = await startRegistry(
    [
      { name: "fixture-parent", version: "1.0.1", published: OLD },
      { name: "fixture-lib", version: "1.0.0", published: OLD },
      { name: "fixture-lib", version: "1.0.1", published: nested },
    ],
    new Map([
      ["fixture-parent@1.0.1", parent],
      ["fixture-lib@1.0.0", lib],
      ["fixture-lib@1.0.1", nestedLib],
    ]),
  );
  try {
    const result = await installVerifiedTarball({
      tarball: app.tarball,
      installDir: newInstallDir(root),
      env: installEnv(root),
      now: NOW,
      registry: registry.url,
      timeoutMs: 5_000,
      bundled: true,
    });
    return { result, error: undefined };
  } catch (error) {
    return { result: undefined, error: error as Error };
  } finally {
    await registry.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("a bundle whose nested folder npm leaves out of both locks is refused", async () => {
  const { error } = await installNestedBundle({ notes: true, nested: YOUNG });
  expect(error?.name).toBe("ReleaseAgeUnchecked");
  expect(error?.message).toContain(
    "node_modules/@tpsdev-ai/bob/node_modules/fixture-parent/node_modules/fixture-lib: fixture-lib@1.0.1",
  );
}, 120_000);

test("the same bundle without the file is refused for a version published after the cutoff", async () => {
  const { error } = await installNestedBundle({ notes: false, nested: YOUNG });
  expect(error?.name).toBe("ReleaseAgeRefused");
  expect(error?.message).toContain("fixture-lib@1.0.1");
  expect(error?.message).toContain("after the release-age cutoff");
}, 120_000);

test("without the file, two old versions install", async () => {
  const { result, error } = await installNestedBundle({ notes: false, nested: OLD });
  expect(error).toBeUndefined();
  expect(result?.checked).toBeGreaterThan(0);
}, 120_000);

test("a failed bundled install preserves the stand-in's stderr", async () => {
  const { error } = await installWithStandIn({}, "echo no room >&2; exit 3");
  expect(error?.name).toBe("InstallFailed");
  expect(error?.message).toBe("npm install failed after the release-age check: exit 3");
  expect((error as Error & { output?: string }).output).toContain("no room");
}, 120_000);

test("BundleIncomplete names fixture-indirect when the bundle omits it", async () => {
  const { error } = await installBundle(
    [
      { name: "fixture-lib", version: "1.0.0", published: OLD },
      { name: "fixture-indirect", version: "1.0.0", published: OLD },
    ],
    { version: "1.0.0", dependencies: { "fixture-indirect": "1.0.0" } },
  );
  expect(error?.name).toBe("BundleIncomplete");
  expect(error?.message).toContain("fixture-indirect@1.0.0");
  expect(error?.message).not.toContain("fixture-lib");
}, 120_000);

test("an inherited exclusion is refused before resolving against the registry", async () => {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-age-exclude-"));
  const tarball = appFixture(root, "fixture-excluded-lib");
  const registry = await startRegistry(
    [{ name: "fixture-excluded-lib", version: "1.0.0", published: "2020-01-01T00:00:00.000Z" }],
    new Map([
      ["fixture-excluded-lib@1.0.0", { bytes: tarball.bytes, integrity: tarball.integrity }],
    ]),
  );
  try {
    const installDir = newInstallDir(root);
    const { userconfig, globalconfig } = configPaths(root);
    const env = {
      ...baseEnv(root),
      npm_config_cache: join(root, "cache"),
      npm_config_userconfig: userconfig,
      npm_config_globalconfig: globalconfig,
      npm_config_min_release_age_exclude: "fixture-excluded-lib",
    };
    let error: Error | undefined;
    try {
      await installVerifiedTarball({
        tarball: tarball.tarball,
        installDir,
        env,
        now: NOW,
        registry: registry.url,
      });
    } catch (caught) {
      error = caught as Error;
    }
    expect(error?.name).toBe("InheritedNpmConfigRefused");
    expect(error?.message).toContain("npm_config_min_release_age_exclude");
    expect(registry.requests).toEqual([]);
    expect(existsSync(join(installDir, "package-lock.json"))).toBe(false);
  } finally {
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

async function npmrcRefusal(where: "install" | "home") {
  const root = mkdtempSync(join(tmpdir(), `bob-pack-npmrc-${where}-`));
  const tarball = appFixture(root, "fixture-npmrc-lib");
  const installDir = newInstallDir(root);
  const env = installEnv(root);
  const npmrc = where === "install" ? join(installDir, ".npmrc") : join(env.HOME, ".npmrc");
  writeFileSync(npmrc, "before=2030-01-01T00:00:00.000Z\n");
  let error: Error | undefined;
  try {
    await installVerifiedTarball({ tarball: tarball.tarball, installDir, env, now: NOW });
  } catch (caught) {
    error = caught as Error;
  }
  return { root, error, npmrc, installDir };
}

test.each(["install", "home"] as const)(
  "a .npmrc in the %s scratch directory is refused",
  async (where) => {
    const { root, error, npmrc, installDir } = await npmrcRefusal(where);
    try {
      expect(error?.name).toBe("InheritedNpmConfigRefused");
      expect(error?.message).toContain(npmrc);
      expect(existsSync(join(installDir, "package-lock.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);

const checkoutVersion = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
).version;
const packedVersion = checkoutVersion === "9.8.7" ? "9.8.6" : "9.8.7";
const stampCheck = "the packed stamp's version matches the packed package.json";

async function verifyPack(
  stampVersion: string | string[] | undefined,
  options: {
    manifestVersion?: string | string[];
    oversized?: "stamp" | "manifest";
    stdoutDelayMs?: number;
    stderrDelayMs?: number;
    /** Modules to preload into the verify-pack process. */
    preload?: string[];
    /** Shell code for the npm install calls. The default fails the initial lockfile request. */
    install?: string;
  } = {},
) {
  const { manifestVersion = packedVersion, oversized, stdoutDelayMs, stderrDelayMs } = options;
  const root = mkdtempSync(join(tmpdir(), "bob-pack-refusal-"));
  try {
    const fixture = join(root, "fixture");
    const padding = oversized ? "x".repeat(2 * 1024 * 1024) : undefined;
    for (const file of [
      "bin/bob",
      "dist/cli.js",
      "roles/ea/soul.md",
      ...["fixture", "discord", "flair", "observatory"].map(
        (c) => `dist/capabilities/${c}/index.js`,
      ),
    ]) {
      mkdirSync(dirname(join(fixture, file)), { recursive: true });
      writeFileSync(join(fixture, file), "");
    }
    mkdirSync(join(fixture, "node_modules", "fixture-lib"), { recursive: true });
    writeFileSync(
      join(fixture, "node_modules", "fixture-lib", "package.json"),
      JSON.stringify({ name: "fixture-lib", version: "1.0.0" }),
    );
    writeFileSync(
      join(fixture, "package.json"),
      JSON.stringify({
        name: "pack-fixture",
        version: manifestVersion,
        dependencies: { "fixture-lib": "^1.0.0" },
        bundleDependencies: ["fixture-lib"],
        padding: oversized === "manifest" ? padding : undefined,
      }),
    );
    writeFileSync(
      join(fixture, "dist/build-info.json"),
      JSON.stringify({
        version: stampVersion,
        padding: oversized === "stamp" ? padding : undefined,
      }),
    );
    const bin = join(root, "bin");
    mkdirSync(bin);
    const realNpm = spawnSync("which", ["npm"], { encoding: "utf8" }).stdout.trim();
    expect(realNpm).toMatch(/npm$/);
    const realBun = spawnSync("which", ["bun"], { encoding: "utf8" }).stdout.trim();
    expect(realBun).toMatch(/bun$/);
    writeFileSync(
      join(bin, "npm"),
      [
        "#!/bin/sh",
        'if [ "$1" = "pack" ]; then',
        '  cd "$BOB_PACK_FIXTURE" || exit 1',
        `  exec ${JSON.stringify(realNpm)} "$@"`,
        "fi",
        // Shell code for the npm install calls. The default fails the initial lockfile request.
        ...(options.install !== undefined
          ? [options.install]
          : [
              'echo "npm error code ETARGET" >&2',
              'echo "npm error notarget No matching version found for fixture-lib@^1.0.0." >&2',
              "exit 1",
            ]),
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "bun"),
      [
        "#!/bin/sh",
        // stage-package.mjs's own Bun install in its scratch folder is not part
        // of what this test measures, so it succeeds without touching a
        // registry.
        'case "$PWD" in',
        "  */bob-stage-package-*) exit 0 ;;",
        "esac",
        `exec ${JSON.stringify(realBun)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env = baseEnv(root);
    env.BOB_PACK_FIXTURE = fixture;
    env.TMPDIR = root;
    env.PATH = `${bin}:${process.env.PATH ?? ""}`;
    const marker = join(root, "cli.marker");
    env.BOB_CLI_MARKER = marker;
    const preloads = [
      ...(options.preload ?? []),
      ...(stdoutDelayMs
        ? ['data:text/javascript,process.stdout.write("o".repeat(900 * 1024))']
        : []),
    ];
    const child = Bun.spawn(
      ["node", ...preloads.flatMap((module) => ["--import", module]), VERIFY_PACK],
      {
        cwd: join(import.meta.dir, ".."),
        env,
        stdout: "pipe",
        stderr: "pipe",
        lazy: true,
        timeout: 120_000,
      },
    );
    async function read(stream: "stdout" | "stderr", delayMs?: number) {
      if (delayMs) await Bun.sleep(delayMs);
      return new Response(child[stream]).text();
    }
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      read("stdout", stdoutDelayMs),
      read("stderr", stderrDelayMs),
    ]);
    expect(readdirSync(root).filter((name) => name.startsWith("bob-verify-pack-"))).toEqual([]);
    return { status, stdout, stderr, cliRan: existsSync(marker) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("an install refusal removes scratch without --keep", async () => {
  const result = await verifyPack(packedVersion);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("npm dependency resolution failed under the release-age cutoff");
}, 180_000);

test("an installed package that bun.lock does not have stops the check before the installed CLI runs", async () => {
  const publishTime = Buffer.from(
    'globalThis.fetch=async()=>new Response(JSON.stringify({time:{"1.0.0":"2020-01-01T00:00:00.000Z"}}),{status:200});',
  ).toString("base64");
  const result = await verifyPack(packedVersion, {
    preload: [`data:text/javascript;base64,${publishTime}`],
    install: `mkdir -p node_modules/.bin node_modules/fixture-lib
echo '{"packages":{"node_modules/fixture-lib":{"version":"1.0.0","inBundle":true}}}' > package-lock.json
echo '{"name":"fixture-lib","version":"1.0.0"}' > node_modules/fixture-lib/package.json
printf '#!/bin/sh\\n: > "$BOB_CLI_MARKER"\\n' > node_modules/.bin/bob
chmod +x node_modules/.bin/bob`,
  });
  expect(result.status).toBe(1);
  expect(result.cliRan).toBe(false);
  expect(result.stderr.split("\n")).toEqual([
    "  FAIL  each package found in the installed tree is a version bun.lock has (bob itself excepted)",
    "        node_modules/fixture-lib: fixture-lib@1.0.0 is not in bun.lock (bun.lock has none)",
    "",
  ]);
  expect(result.stdout.endsWith("\nthe installed tree\n")).toBe(true);
}, 180_000);

test("matching packed versions pass the stamp check despite a different checkout version", async () => {
  const result = await verifyPack(packedVersion);
  expect(result.stdout.split("\n")).toContain(`  ok    ${stampCheck} — ${packedVersion}`);
  expect(result.stdout).toContain("install (clean dir");
}, 180_000);

test("a delayed stdout reader receives the stamp success and final install heading", async () => {
  const result = await verifyPack(packedVersion, { stdoutDelayMs: 1_000 });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("npm error code ETARGET");
  expect(result.stdout.includes(`\n  ok    ${stampCheck} — ${packedVersion}\n`)).toBe(true);
  expect(result.stdout.endsWith("\ninstall (clean dir, isolated HOME + npm cache)\n")).toBe(true);
}, 180_000);

test("a packed stamp matching the checkout but differing from the packed manifest fails before install", async () => {
  const result = await verifyPack(checkoutVersion);
  expect(result.status).toBe(1);
  expect(result.stderr.split("\n")).toEqual([
    `  FAIL  ${stampCheck}`,
    `        the packed build stamp says ${checkoutVersion}, but the packed package.json says ${packedVersion}; rebuild (\`bun run build\`) before packing`,
    "",
  ]);
  expect(result.stdout).not.toContain("install (clean dir");
}, 180_000);

test("a large stamp mismatch delivers the complete remedy to a delayed stderr reader", async () => {
  const stampVersion = "x".repeat(900 * 1024);
  const result = await verifyPack(stampVersion, { stderrDelayMs: 1_000 });
  expect(result.status).toBe(1);
  const line = `        the packed build stamp says ${stampVersion}, but the packed package.json says ${packedVersion}; rebuild (\`bun run build\`) before packing\n`;
  expect(result.stderr.endsWith(line)).toBe(true);
}, 180_000);

test.each([
  ["omitted", undefined],
  ["empty", ""],
] as const)(
  "an %s stamp version fails before install with the manifest version and remedy",
  async (_, stampVersion) => {
    const result = await verifyPack(stampVersion);
    expect(result.status).toBe(1);
    expect(result.stderr.split("\n")).toEqual([
      `  FAIL  ${stampCheck}`,
      `        the packed build stamp has a missing or invalid version; the packed package.json says "${packedVersion}"; rebuild (\`bun run build\`) before packing`,
      "",
    ]);
    expect(result.stdout).not.toContain("install (clean dir");
  },
  180_000,
);

test("an array-valued manifest version fails before install with the type and remedy", async () => {
  const result = await verifyPack("9.8.7", { manifestVersion: ["9.8.7"] });
  expect(result.status).toBe(1);
  expect(result.stderr.split("\n")).toEqual([
    `  FAIL  ${stampCheck}`,
    "        the packed package.json has a non-string version (array); rebuild (`bun run build`) before packing",
    "",
  ]);
  expect(result.stdout).not.toContain("install (clean dir");
}, 180_000);

test("an array-valued stamp version fails before install with the manifest version and remedy", async () => {
  const result = await verifyPack(["9.8.7"], { manifestVersion: "9.8.7" });
  expect(result.status).toBe(1);
  expect(result.stderr.split("\n")).toEqual([
    `  FAIL  ${stampCheck}`,
    '        the packed build stamp has a missing or invalid version; the packed package.json says "9.8.7"; rebuild (`bun run build`) before packing',
    "",
  ]);
  expect(result.stdout).not.toContain("install (clean dir");
}, 180_000);

test.each([
  ["stamp", "package/dist/build-info.json"],
  ["manifest", "package/package.json"],
] as const)(
  "an oversized %s reports the tar read error before install",
  async (oversized, member) => {
    const result = await verifyPack(packedVersion, { oversized });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `  FAIL  ${stampCheck}\n        could not read ${member} from tarball\n`,
    );
    expect(result.stderr).toContain("ENOBUFS");
    expect(result.stdout).not.toContain("install (clean dir");
  },
  180_000,
);
