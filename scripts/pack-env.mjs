// The isolated environment for npm commands that pack or install bob.
//
// npm does not read bunfig.toml. npm's `before` config filters what npm
// resolves; scripts/verify-pack-install.mjs checks the publish times apart from
// that. This module builds the environment once: a scratch HOME, npm cache and
// user/global config, TMPDIR and compile cache under `root`, and the `before`
// cutoff from scripts/release-age-env.mjs. Callers pass the result to every npm command
// they run, so the cutoff cannot be applied to one command and forgotten on
// the next.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseAgeCutoff, releaseAgeInstallEnv } from "./release-age-env.mjs";

/**
 * Create the scratch directories under `root` and return the environment plus
 * the paths a caller may need. Throws what releaseAgeInstallEnv throws when
 * the inherited environment holds npm config that could relax the cutoff.
 */
export function createPackEnv(root, { now = Date.now() } = {}) {
  const home = join(root, "home");
  const cache = join(root, "npm-cache");
  const config = join(root, "npm-config");
  const tmp = join(root, "tmp");
  const compileCache = join(root, "node-compile-cache");
  for (const dir of [home, cache, config, tmp, compileCache]) {
    mkdirSync(dir, { recursive: true });
  }
  const userConfig = join(config, "user.npmrc");
  const globalConfig = join(config, "global.npmrc");
  writeFileSync(userConfig, "");
  writeFileSync(globalConfig, "");

  const env = releaseAgeInstallEnv({ ...process.env, HOME: home }, now, {
    npm_config_cache: cache,
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
    TMPDIR: tmp,
    NODE_COMPILE_CACHE: compileCache,
  });
  return { env, home, cache, config, tmp, compileCache, cutoff: releaseAgeCutoff(now) };
}
