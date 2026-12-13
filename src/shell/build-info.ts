// The build stamp: dist/build-info.json, written by scripts/write-build-info.mjs
// after tsc. The reader resolves it beside the installed package, the same way
// doctor.ts resolves package.json, and falls back to the package version and an
// unknown commit when the file is missing or malformed.

import { readFileSync } from "node:fs";
import { buildInfoPath } from "./build-info-path.js";

export interface BuildInfo {
  version: string;
  commit: string;
  dirty?: boolean;
}

const PACKAGE_JSON = new URL("../../package.json", import.meta.url);
const BUILD_INFO = buildInfoPath(new URL("../../", import.meta.url));

function packageVersion(packageJsonPath: string | URL): string {
  try {
    const manifest: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    if (manifest !== null && typeof manifest === "object" && !Array.isArray(manifest)) {
      const version = (manifest as { version?: unknown }).version;
      if (typeof version === "string" && version !== "" && !/[\r\n\u2028\u2029]/.test(version))
        return version;
    }
  } catch {
    // Fall through to the unknown version.
  }
  return "unknown";
}

function isBuildInfo(value: unknown): value is BuildInfo {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const info = value as Record<string, unknown>;
  if (
    typeof info.version !== "string" ||
    info.version === "" ||
    /[\r\n\u2028\u2029]/.test(info.version)
  )
    return false;
  if (
    typeof info.commit !== "string" ||
    (info.commit !== "unknown" && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$(?![\s\S])/.test(info.commit))
  )
    return false;
  if (info.dirty !== undefined && typeof info.dirty !== "boolean") return false;
  return true;
}

export function readBuildInfo(
  buildInfoPath: string | URL = BUILD_INFO,
  packageJsonPath: string | URL = PACKAGE_JSON,
): BuildInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(buildInfoPath, "utf8"));
  } catch {
    return { version: packageVersion(packageJsonPath), commit: "unknown" };
  }
  if (!isBuildInfo(parsed)) {
    return { version: packageVersion(packageJsonPath), commit: "unknown" };
  }
  return parsed;
}

export function buildIdentityLine(info: BuildInfo): string {
  if (info.commit === "unknown") return `Running bob ${info.version}, commit unknown`;
  const short = info.commit.slice(0, 12);
  return `Running bob ${info.version}, commit ${short}${
    info.dirty ? ", with uncommitted changes" : ""
  }`;
}

export function appendBuildIdentity(prompt: string, info: BuildInfo = readBuildInfo()): string {
  const line = buildIdentityLine(info);
  if (prompt === "") return line;
  return prompt.endsWith("\n") ? `${prompt}${line}` : `${prompt}\n${line}`;
}
