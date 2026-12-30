// Create scratch npm configuration and cache paths and set the release-age cutoff
// for packing or installation.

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
