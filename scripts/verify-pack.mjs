#!/usr/bin/env node
// scripts/verify-pack.mjs
//
// Proves the PUBLISHED artifact works, by building one and using it.
//
// Every defect this repo has hit around packaging (an uninstallable
// `workspace:` spec, a capability catalog pointing at a path that only exists
// in a checkout, capability packages resolved through a name that would never
// be published) shared one property: the monorepo was green the whole time.
// The only thing that catches that class is packing a tarball, installing it
// somewhere with nothing else in it, and running the result. So this script
// does exactly that, and CI runs it for a pull request to main.
//
//   stage-package →  npm install the tarball into a scratch dir  →
//   run the installed `bob` binary  →  resolve + LOAD the capabilities named below
//   through the installed package  →  assert the tools are registered  →
//   break the install on purpose and assert the failure is a named, clean,
//   exit-1 error rather than a silent under-equipped agent.
//
// npm, not bun, on purpose: npm is what a user runs and what the release
// pipeline publishes with, and npm is the one that does NOT rewrite specs when
// it builds a tarball. A bun-based check passes on artifacts npm would break.
//
// Usage: node scripts/verify-pack.mjs [--tarball <path>] [--keep]
//   --tarball  check this tarball instead of staging a new one
//   --keep     leave the scratch dir in place for inspection

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { bundleProblems, requireLockVersions, tarballProblems } from "./pack-checks.mjs";
import { createPackEnv } from "./pack-env.mjs";
import { tarballListing } from "./pack-listing.mjs";
import { stampVersionProblem } from "./pack-stamp.mjs";
import { isResolutionFailure } from "./release-age-env.mjs";
import { installVerifiedTarball } from "./verify-pack-install.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const STAGE_PACKAGE = join(REPO, "scripts", "stage-package.mjs");
const { KEEP, TARBALL_OPTION } = readOptions();

/**
 * The command line. An argument that this script does not know, or a second
 * --tarball, ends it: otherwise it could check another package than the one
 * that was named.
 */
function readOptions() {
  try {
    const { values } = parseArgs({
      options: { keep: { type: "boolean" }, tarball: { type: "string", multiple: true } },
    });
    const paths = values.tarball ?? [];
    if (paths.length > 1 || paths[0] === "") throw new Error("--tarball needs one path");
    return { KEEP: values.keep === true, TARBALL_OPTION: paths[0] };
  } catch (err) {
    console.error(`verify-pack: ${err.message}`);
    process.exit(1);
  }
}

// Capability → a tool it must register once loaded. The point of the whole
// exercise: resolving is not loading, and loading is not registering.
const CAPABILITY_TOOLS = {
  fixture: "bob_fixture_noop",
  discord: "discord_reply",
  flair: "flair_search",
  observatory: "observatory_report",
};

let failures = 0;
const REFUSAL = Symbol("refusal");
function check(name, fn) {
  try {
    const detail = fn();
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    failures++;
    console.error(`  FAIL  ${name}`);
    for (const line of String(err.message).split("\n")) console.error(`        ${line}`);
  }
}

// Run a command, returning { status, stdout, stderr } without throwing. Env is
// scoped to the scratch dir (isolated HOME + npm cache) so nothing here can
// touch the real environment.
function run(cmd, args, opts = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? String(err.message),
    };
  }
}

const scratch = mkdtempSync(join(tmpdir(), "bob-verify-pack-"));
const install = join(scratch, "install");
let ENV;
let CUTOFF;
let home;
const NOW = Date.now();
try {
  ({ env: ENV, cutoff: CUTOFF, home } = createPackEnv(scratch, { now: NOW }));
} catch (err) {
  rmSync(scratch, { recursive: true, force: true });
  console.error(`verify-pack: ${err.name}: ${err.message}`);
  process.exit(1);
}
const agents = join(home, "agents");
for (const d of [install, agents]) mkdirSync(d, { recursive: true });
// This sandbox has no Flair instance, so it must carry no Flair credential
// either. Otherwise the "refuses to half-provision" check below would pass or
// fail on the RUNNER's ambient environment rather than on bob's behaviour —
// a check that fires only where it isn't needed.
delete ENV.FLAIR_ADMIN_PASS;
delete ENV.FLAIR_OPS_TARGET;

try {
  console.log(`scratch: ${scratch}`);
  console.log(`release-age cutoff: ${CUTOFF} (npm_config_before)\n`);

  // ---------------------------------------------------------------- pack ---
  console.log("pack");
  let tarball;
  if (TARBALL_OPTION) {
    tarball = resolve(TARBALL_OPTION);
    if (!existsSync(tarball)) {
      console.error(`--tarball ${TARBALL_OPTION} does not exist`);
      failures++;
      throw REFUSAL;
    }
  } else {
    const out = join(scratch, "staged");
    const staged = run("node", [STAGE_PACKAGE, out], { cwd: REPO, env: process.env });
    if (staged.status !== 0) {
      console.error(staged.stderr || staged.stdout);
      failures++;
      throw REFUSAL;
    }
    tarball = resolve(staged.stdout.trim().split("\n").pop().trim());
  }
  const bytes = run("wc", ["-c", tarball]).stdout.trim().split(/\s+/)[0];
  console.log(`  ok    tarball — ${tarball.split("/").pop()} (${bytes} bytes)`);

  // Exactly one tarball. If a second package ever reappears, this script is
  // the wrong shape and should be failing loudly rather than testing half of it.
  check("the repo publishes exactly one package", () => {
    const pkg = JSON.parse(run("cat", [join(REPO, "package.json")]).stdout);
    if (pkg.private) throw new Error("root package.json is private — nothing would publish");
    if (pkg.workspaces) throw new Error(`root still declares workspaces: ${pkg.workspaces}`);
    return pkg.name;
  });

  check("no `workspace:` spec survives into the packed manifest", () => {
    // npm does NOT rewrite `workspace:` specs when it builds a tarball (bun
    // silently does, which is what made this invisible in local dev). A
    // published package whose dependency is the literal string "workspace:*"
    // fails to install for EVERY user with EUNSUPPORTEDPROTOCOL.
    const json = run("tar", ["-xzOf", tarball, "package/package.json"]).stdout;
    const pkg = JSON.parse(json);
    const bad = [];
    for (const group of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [dep, range] of Object.entries(pkg[group] ?? {})) {
        if (String(range).startsWith("workspace:")) bad.push(`${group}.${dep} = ${range}`);
      }
    }
    if (bad.length) throw new Error(bad.join("\n"));
    return `${Object.keys(pkg.dependencies ?? {}).length} runtime deps, all resolvable`;
  });

  check("the tarball carries the bin shim, the roles and every capability", () => {
    const listing = tarballListing(tarball);
    const required = [
      "package/bin/bob",
      "package/dist/cli.js",
      "package/dist/build-info.json",
      "package/roles/ea/soul.md",
      ...Object.keys(CAPABILITY_TOOLS).map((c) => `package/dist/capabilities/${c}/index.js`),
    ];
    const missing = required.filter((f) => !listing.includes(f));
    if (missing.length) throw new Error(`missing from tarball:\n${missing.join("\n")}`);
    return `${listing.filter(Boolean).length} entries`;
  });

  const failuresBeforeStamp = failures;
  check("the packed stamp's version matches the packed package.json", () => {
    function readMember(member) {
      try {
        return execFileSync("tar", ["-xzOf", tarball, member], { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        throw new Error(
          `could not read ${member} from tarball\n${err.stderr?.trim() || err.message}`,
          {
            cause: err,
          },
        );
      }
    }
    const stamp = JSON.parse(readMember("package/dist/build-info.json"));
    const manifest = JSON.parse(readMember("package/package.json"));
    const problem = stampVersionProblem(stamp, manifest);
    if (problem) throw new Error(problem);
    return manifest.version;
  });
  if (failures > failuresBeforeStamp) throw REFUSAL;

  const packedManifest = JSON.parse(run("tar", ["-xzOf", tarball, "package/package.json"]).stdout);
  const failuresBeforeBundle = failures;
  check(
    "bundleDependencies are the dependencies, and the tarball has a package.json for each",
    () => {
      const problems = bundleProblems({
        manifest: packedManifest,
        listing: tarballListing(tarball),
      });
      if (problems.length) throw new Error(problems.join("\n"));
      return `${packedManifest.bundleDependencies.length} bundled package(s)`;
    },
  );
  check("the tarball carries no npm config, environment file or stray path", () => {
    const listing = tarballListing(tarball);
    const problems = tarballProblems(listing);
    if (problems.length) throw new Error(problems.join("\n"));
    return `${listing.filter(Boolean).length} entries under package/`;
  });
  if (failures > failuresBeforeBundle) throw REFUSAL;

  // ------------------------------------------------------------- install ---
  console.log("\ninstall (clean dir, isolated HOME + npm cache)");
  writeFileSync(
    join(install, "package.json"),
    `${JSON.stringify({ name: "bob-pack-probe", version: "0.0.0", private: true, type: "module" }, null, 2)}\n`,
  );
  let verified;
  try {
    verified = await installVerifiedTarball({
      tarball,
      installDir: install,
      env: ENV,
      now: NOW,
      // The check above refuses a tarball whose bundleDependencies are not its
      // dependencies, so the install here is always from a bundle.
      bundled: true,
    });
  } catch (err) {
    if (err.output) console.error(err.output);
    console.error(`\n${err.name}: ${err.message}`);
    if (err.name === "ResolveFailed" && isResolutionFailure(err.output ?? "")) {
      console.error(`\nnpm dependency resolution failed under the release-age cutoff ${CUTOFF}.`);
      console.error("Options: wait for the 7-day bake, or pin the dependency to an older version.");
    }
    failures++;
    throw REFUSAL;
  }
  const bob = join(install, "node_modules", ".bin", "bob");
  console.log(
    `  ok    npm install <tarball> — exit 0 (${verified.checked} registry version(s) verified)`,
  );

  // ------------------------------------------------- the published graph ---
  // The tarball carries its dependencies itself, so each package that
  // lockVersionProblems finds must be a name@version that bun.lock has.
  console.log("\nthe installed tree");

  const failuresBeforeInstalledTree = failures;
  check(
    "each package found in the installed tree is a version bun.lock has (bob itself excepted)",
    () => {
      const compared = requireLockVersions({ root: install, lock: join(REPO, "bun.lock") });
      return `${compared} package(s) compared`;
    },
  );
  if (failures > failuresBeforeInstalledTree) throw REFUSAL;

  check("the `bob` bin shim is on PATH and executable", () => {
    if (!existsSync(bob)) throw new Error(`no ${bob}`);
    return bob.replace(scratch, "<scratch>");
  });

  // ------------------------------------------------------------- the CLI ---
  console.log("\nthe installed CLI");
  const cli = (...args) => run(bob, args, { cwd: install, env: ENV });

  check("bob help", () => {
    const r = cli("help");
    if (r.status !== 0) throw new Error(`exit ${r.status}\n${r.stderr}`);
    if (!r.stdout.includes("Bob — moldable office-agent shell")) {
      throw new Error("help banner missing");
    }
    return "exit 0";
  });

  check("bob --version prints the identity in the packed stamp", () => {
    const packedStamp = run("tar", ["-xzOf", tarball, "package/dist/build-info.json"]);
    if (packedStamp.status !== 0) throw new Error(`no stamp in tarball\n${packedStamp.stderr}`);
    const stamp = JSON.parse(packedStamp.stdout);
    const expected =
      stamp.commit === "unknown"
        ? `Running bob ${stamp.version}, commit unknown`
        : `Running bob ${stamp.version}, commit ${stamp.commit.slice(0, 12)}${
            stamp.dirty ? ", with uncommitted changes" : ""
          }`;
    const r = cli("--version");
    if (r.status !== 0) throw new Error(`exit ${r.status}\n${r.stderr}`);
    if (r.stdout.trim() !== expected) {
      throw new Error(`expected "${expected}", got "${r.stdout.trim()}"`);
    }
    return expected;
  });

  check("bob onboard --dry-run (reads the shipped role templates)", () => {
    const r = cli("onboard", "packbot", "--role", "ea", "--context-window", "131072", "--dry-run");
    if (r.status !== 0) throw new Error(`exit ${r.status}\n${r.stderr}`);
    // The role template has to have come out of the tarball, not a checkout.
    if (!r.stdout.includes("soul (from template")) throw new Error("role template not loaded");
    return "exit 0";
  });

  // --no-flair: this sandbox has no Flair instance and no admin credential, and
  // onboarding a Flair-native agent needs both. The explicit opt-out is the
  // supported way to scaffold without an identity — the check below pins the
  // other branch, that WITHOUT the opt-out bob refuses rather than shipping a
  // half-provisioned agent (#93).
  check("bob onboard --no-interactive --no-flair (scaffolds a real agent)", () => {
    const r = cli(
      "onboard",
      "packbot",
      "--role",
      "ea",
      "--context-window",
      "131072",
      "--no-interactive",
      "--no-flair",
    );
    if (r.status !== 0) throw new Error(`exit ${r.status}\n${r.stderr}`);
    return "exit 0";
  });

  check("bob onboard REFUSES to half-provision when it cannot register (#93)", () => {
    // No FLAIR_ADMIN_PASS and no ~/.flair/admin-pass in this sandbox, so the
    // Agent record cannot be created. The published artifact must FAIL here —
    // a zero exit would mean it shipped an agent with a keypair and no
    // identity, which is the defect the flag above exists to opt out of.
    const r = cli(
      "onboard",
      "packbot-unregistered",
      "--role",
      "ea",
      "--context-window",
      "131072",
      "--no-interactive",
    );
    if (r.status === 0) throw new Error("exit 0 — onboard silently skipped registration");
    const out = `${r.stdout}${r.stderr}`;
    if (!out.includes("no admin credential available")) {
      throw new Error(`failed, but not for the stated reason:\n${out.slice(0, 400)}`);
    }
    // Actionable: names the env var, the file, and the manual fallback.
    for (const needle of ["FLAIR_ADMIN_PASS", "admin-pass", "flair agent add", "--no-flair"]) {
      if (!out.includes(needle)) throw new Error(`message omits ${needle}`);
    }
    return `exit ${r.status}, actionable`;
  });

  check("bob doctor", () => {
    // doctor exits 1 when a check fails, which is expected for a freshly
    // scaffolded agent with no keys — what matters is that it RUNS and reports.
    const r = cli("doctor", "packbot");
    if (r.status !== 0 && r.status !== 1) throw new Error(`exit ${r.status}\n${r.stderr}`);
    if (!r.stdout.includes("agent dir")) throw new Error("no doctor report");
    return `exit ${r.status}, report printed`;
  });

  check("bob doctor reads the bun version from the packed manifest (#355)", () => {
    // The `bun version` finding resolves package.json beside the installed
    // module. Write a version the checkout does not declare into the INSTALLED
    // manifest: if doctor names it, the finding was read from the installed
    // package, not from a checkout beside this script.
    const manifest = join(install, "node_modules", "@tpsdev-ai", "bob", "package.json");
    const original = readFileSync(manifest, "utf8");
    try {
      const pkg = JSON.parse(original);
      pkg.packageManager = "bun@9.9.9";
      writeFileSync(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
      const r = cli("doctor", "packbot");
      const out = `${r.stdout}${r.stderr}`;
      if (!out.includes("bun version"))
        throw new Error(`no bun version finding:\n${out.slice(0, 400)}`);
      if (!out.includes("9.9.9")) {
        throw new Error(`finding did not read the installed manifest:\n${out.slice(0, 400)}`);
      }
      return "finding read the installed manifest";
    } finally {
      writeFileSync(manifest, original);
    }
  });

  // ------------------------------------------------------- capabilities ----
  // The one that matters. Resolution is not loading and loading is not
  // registering — pi records an extension it cannot load and CONTINUES, so an
  // agent comes up with none of its tools and exit code 0. Drive pi's real
  // resource loader against the INSTALLED package and assert the tools exist.
  console.log("\ncapabilities, loaded from the installed package");
  // Inside the installed package, so the bare `@earendil-works/...` import
  // resolves to the copy the package carries (bundled or hoisted).
  const probe = join(install, "node_modules", "@tpsdev-ai", "bob", "probe.mjs");
  writeFileSync(
    probe,
    `import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";

const WANT = ${JSON.stringify(CAPABILITY_TOOLS)};
const cwd = mkdtempSync(join(tmpdir(), "bob-probe-cwd-"));
const agentDir = mkdtempSync(join(tmpdir(), "bob-probe-pi-"));
const tokenFile = join(cwd, "bot.token");
writeFileSync(tokenFile, "invalid.token.value\\n", "utf8");

// Config the capabilities read from the environment. Paths and ids only — the
// schemas forbid an inlined secret, and nothing here is one.
process.env.BOB_PERSISTENT = "";
process.env.BOB_CAP_FIXTURE = JSON.stringify({});
process.env.BOB_CAP_DISCORD = JSON.stringify({ tokenFile, channelIds: ["123456789012345678"] });
process.env.BOB_CAP_FLAIR = JSON.stringify({ url: "http://127.0.0.1:9", agentId: "packbot", keyFile: "/dev/null" });
process.env.BOB_CAP_OBSERVATORY = JSON.stringify({
  observatoryUrl: "http://127.0.0.1:9",
  officeId: "packoffice",
  officeKeyFile: "/dev/null",
  agents: [{ agentId: "packbot" }],
});

const out = { resolved: {}, errors: [], tools: [] };
const sources = [];
for (const name of Object.keys(WANT)) {
  const url = import.meta.resolve("@tpsdev-ai/bob/capabilities/" + name);
  const path = fileURLToPath(url);
  out.resolved[name] = path;
  sources.push(path);
}
try {
  const loader = new DefaultResourceLoader({ cwd, agentDir, additionalExtensionPaths: sources });
  await loader.reload();
  out.errors = loader.getExtensions().errors ?? [];
  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd) });
  out.tools = session.getAllTools().map((t) => t.name);
  session.dispose();
} finally {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
}
console.log("__PROBE__" + JSON.stringify(out));
`,
  );

  const probed = run("node", [probe], { cwd: install, env: ENV });
  const marker = probed.stdout.split("__PROBE__")[1];
  if (!marker) {
    console.error(`  FAIL  capability probe did not run\n${probed.stderr || probed.stdout}`);
    failures++;
  } else {
    const result = JSON.parse(marker.trim());
    check("every capability resolves INSIDE the installed package", () => {
      // realpath: node's resolver returns resolved paths, and on macOS the
      // scratch dir lives under a /var → /private/var symlink.
      const root = realpathSync(join(install, "node_modules", "@tpsdev-ai", "bob"));
      const wrong = Object.entries(result.resolved).filter(([, p]) => !p.startsWith(root));
      if (wrong.length) throw new Error(wrong.map(([n, p]) => `${n} -> ${p}`).join("\n"));
      return `${Object.keys(result.resolved).length} capabilities`;
    });
    check("pi loads every capability with zero extension errors", () => {
      if (result.errors.length) throw new Error(JSON.stringify(result.errors, null, 2));
      return "0 errors";
    });
    for (const [cap, tool] of Object.entries(CAPABILITY_TOOLS)) {
      check(`capability "${cap}" registered ${tool}`, () => {
        if (!result.tools.includes(tool)) {
          throw new Error(`session tools: ${result.tools.join(", ") || "(none)"}`);
        }
        return "registered";
      });
    }
  }

  // -------------------------------------------------- the failure path -----
  // A partially-installed capability must be a hard, named, exit-1 error. This
  // is the guard against the original defect returning: pi is silent about an
  // extension it cannot load, so if Bob is silent too, an agent boots with no
  // tools and says nothing.
  console.log("\nthe missing-capability failure path");
  const agentDir = join(agents, "packbot");
  writeFileSync(
    join(agentDir, "bob.yaml"),
    [
      "provider:",
      "  name: anthropic",
      "  model: claude-sonnet-4-6",
      "  context_window: 200000",
      "",
      "capabilities:",
      "  - flair",
      "",
      "flair:",
      "  url: http://127.0.0.1:9",
      "  agentId: packbot",
      "  keyFile: /dev/null",
      "",
    ].join("\n"),
  );
  const flairDir = join(
    install,
    "node_modules",
    "@tpsdev-ai",
    "bob",
    "dist",
    "capabilities",
    "flair",
  );
  const stashed = `${flairDir}.stashed`;
  renameSync(flairDir, stashed);
  const broken = cli("run", "packbot", "say hi");
  renameSync(stashed, flairDir);

  check("a capability whose extension is missing exits 1", () => {
    if (broken.status !== 1) throw new Error(`exit ${broken.status}, expected 1`);
    return "exit 1";
  });
  check("...with a message naming the capability and the remedy", () => {
    const msg = broken.stderr + broken.stdout;
    for (const want of ['capability "flair"', "not present in this install", "bob.yaml"]) {
      if (!msg.includes(want)) throw new Error(`message lacks ${JSON.stringify(want)}:\n${msg}`);
    }
    return "named + actionable";
  });
  check("...and no stack trace", () => {
    const msg = broken.stderr + broken.stdout;
    for (const noise of ["ERR_MODULE_NOT_FOUND", "    at ", "node:internal"]) {
      if (msg.includes(noise)) throw new Error(`message leaks ${JSON.stringify(noise)}:\n${msg}`);
    }
    return "clean";
  });

  console.log(`\n${failures === 0 ? "PASS" : `FAIL — ${failures} check(s)`}`);
} catch (err) {
  if (err !== REFUSAL) throw err;
} finally {
  if (KEEP) console.log(`\nkept: ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
}

await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(failures === 0 ? 0 : 1);
