export function buildInfoPath(packageRoot: URL): URL {
  return new URL("dist/build-info.json", packageRoot);
}
