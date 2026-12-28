// The listing a tarball check reads must be the whole listing. A bundle's is
// larger than a megabyte, and execFileSync throws ENOBUFS at that size, so a
// check that caught the error and returned err.stdout would see only a part of
// the list.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tarballProblems } from "../scripts/pack-checks.mjs";
import { tarballListing } from "../scripts/pack-listing.mjs";

test("a listing longer than 1 MiB reaches a .npmrc in its last entry", () => {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-listing-"));
  try {
    const many = join(root, "package", "many");
    mkdirSync(many, { recursive: true });
    const names: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      const name = `f${i}-${"padpadpadpad".repeat(6)}`;
      writeFileSync(join(many, name), "");
      names.push(`package/many/${name}`);
    }
    mkdirSync(join(root, "package", "zz"), { recursive: true });
    writeFileSync(join(root, "package", "zz", ".npmrc"), "");
    names.push("package/zz/.npmrc");
    const list = join(root, "members.txt");
    writeFileSync(list, `${names.join("\n")}\n`);

    const tarball = join(root, "fixture.tgz");
    const tar = spawnSync("tar", ["czf", tarball, "-C", root, "-T", list], {
      encoding: "utf8",
    });
    expect(tar.status).toBe(0);

    const listing = tarballListing(tarball);
    expect(listing.join("\n").length).toBeGreaterThan(1024 * 1024);
    expect(listing.filter(Boolean).at(-1)).toBe("package/zz/.npmrc");
    const problems = tarballProblems(listing);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("package/zz/.npmrc");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("a path that does not exist throws", () => {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-listing-"));
  try {
    expect(() => tarballListing(join(root, "absent.tgz"))).toThrow("could not list");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file that is no gzip throws", () => {
  const root = mkdtempSync(join(tmpdir(), "bob-pack-listing-"));
  try {
    const file = join(root, "not-a-tarball.tgz");
    writeFileSync(file, "not a tarball\n");
    expect(() => tarballListing(file)).toThrow("could not list");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
