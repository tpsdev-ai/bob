// `bob doctor <name>` — health check for an onboarded agent.
//
// Walks the expected per-agent layout + checks each piece. Output is
// per-check status + an actionable fix-hint when something's wrong, so
// when Pulse breaks at 4pm, `bob doctor pulse` tells you why in 10
// seconds, not 10 minutes of grep.
//
// PR-1 shipped this as a stub. PR-22 makes it real.
//
// Checks (all soft — doctor never modifies state):
//   - agent dir, soul.md, bob.yaml, launcher (exists + perms)
//   - Ed25519 keypair (private 0600, public exists)
//   - .pi-agent/auth.json + models.json (PR-16a wrote these when
//     provider was exe-dev-gateway)
//   - provider.context_window (bob#225): FAILS when bob.yaml cannot be read
//     or its provider: block cannot be parsed, before any model or window
//     outcome is chosen. For a readable bob.yaml whose provider: block parses:
//     FAILS when it declares provider.model without provider.context_window (a
//     session for that model refuses to start without it), naming the exact
//     line to add; SKIPS when it declares no provider.model; OK when it
//     declares both
//   - launch config (bob#605): calls resolveRunConfig, as `bob run` does, and FAILS with its
//     message when it refuses bob.yaml or the adopted position
//   - bun version (bob#355): the host's installed bun against the version
//     package.json's packageManager declares (the version bob's lockfile is
//     written with). Host-level, so it is checked before the agent directory
//     and reports even when the agent does not exist yet. FAILS on a mismatch,
//     on an installed bun whose version cannot be determined, and on a
//     declaration that is absent or whose package.json cannot be read, is not
//     JSON, or is not a JSON object — a host whose bun has moved may fail
//     'bun install --frozen-lockfile' before anything else runs, so doctor names
//     the remedy here instead
//   - TPS mail inbox dir + new/cur counts
//   - Discord token file (if path-hint exists)
//   - tps-mail (bob#200): FAILS when channels.tps_mail is declared with no
//     capability to honour it, when the capability's config is invalid (an
//     empty senders allow-list above all), when the agent has no Flair identity,
//     when the inbox is missing, when this host is not a TPS delivery target
//     (#134), when the reply transport (the tps CLI, the signing key) is
//     missing, or when the tps CLI on PATH does not take the reply contract
//     (`mail send --stdin --reply-to`); and surfaces refused counts per reason,
//     dispatch failures and reply failures.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  expandHome,
  TPS_MAIL_CAPABILITY,
  type TpsMailCapabilityConfig,
  validateTpsMailConfig,
} from "../capabilities/tps-mail/config.js";
import { REFUSAL_REASONS } from "../capabilities/tps-mail/envelope.js";
import { publicUnicastPolicy } from "../capabilities/web/address.js";
import { validateWebConfig } from "../capabilities/web/config.js";
import { resolveWebSettings, type WebSettings } from "../capabilities/web/core.js";
import { isWebFetchError } from "../capabilities/web/errors.js";
import { admitUrl, WEB_PORTS } from "../capabilities/web/url-admission.js";
import { AGENT_NAME } from "./agent-name.js";
import {
  type ProviderLimitsBlock,
  parseBobYamlBlock,
  readAgentRole,
  readBlock,
  readBobYamlText,
  readCapabilities,
  readPrivateAnswers,
  readProviderLimits,
  readResident,
  readTools,
  readWorkRoot,
  type ToolsBlock,
} from "./bob-yaml.js";
import { lookupCapability } from "./capability-catalog.js";
import { conditionalToolRefusals, projectPrivateMemories } from "./capability-loader.js";
import { WORK_ROOT_MAX_CHILD_DIRECTORIES, workTreeCandidates } from "./edit-evidence.js";
import { GooglePolicyError, readGooglePolicy } from "./google-broker/policy.js";
import { offeredReadTools } from "./google-broker/private-reads.js";
import type { BobRole } from "./index.js";
import { SUBSCRIPTION_PROVIDERS, subscriptionCredentialCheck } from "./login.js";
import { readTpsMailIdentity, type TpsMailIdentity, tpsMailStatsPath } from "./mail-consumer.js";
import { loadOverrides } from "./overrides.js";
import { presenceIdentityProblem } from "./presence-identity.js";
import { sharedNames } from "./private-answers.js";
import { nextProvider, readProviderEpisode } from "./provider-episode.js";
import { type ProviderRegistry, providerRecord } from "./provider-registry.js";
import { loadRole, type RoleTemplate } from "./role-loader.js";
import {
  declaredProviderModel,
  declaredProviderName,
  effectiveCapabilities,
  mapBobProviderToPi,
  resolveAgentToolPolicy,
  resolveRunConfig,
} from "./run.js";
import {
  auditToolNames,
  capabilityForTool,
  residentDroppedTools,
  residentDroppedWebTools,
  type ToolPolicy,
} from "./tool-allowlist.js";

export type CheckStatus = "ok" | "fail" | "skip" | "warn";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail?: string;
  // Single-line hint a user can act on. Omitted for OK/SKIP.
  fix?: string;
}

export interface DoctorReport {
  agent: string;
  agentDir: string;
  checks: DoctorCheck[];
  summary: {
    ok: number;
    fail: number;
    skip: number;
    warn: number;
  };
}

export interface DoctorOptions {
  registry?: ProviderRegistry;
  name: string;
  agentsRoot?: string;
  flairKeysDir?: string;
  // Override for tests. Defaults to process.env.HOME.
  homeDir?: string;
  // Override for tests: the host's bun version doctor would read. Default:
  // probe `bun --version` on PATH.
  installedBunVersion?: string;
  // PATH searched for the tps CLI (tests). Defaults to process.env.PATH.
  pathEnv?: string;
  // Wall-clock bound on the tps reply-contract probe (tests). Default 10 s.
  tpsProbeTimeoutMs?: number;
  // Position grant store + positions root, as the runtime resolves them (tests).
  // Default: <home>/.bob/host and bob's packaged positions.
  hostRoot?: string;
  positionsRoot?: string;
}

// bob#355: the bun version bob's lockfile is written with. package.json's
// packageManager declares it, and CI's setup-bun steps must match it
// (scripts/check-bun-version.mjs). A host whose bun has moved — a Homebrew bun
// upgraded past the lockfile's version — may fail
// `bun install --frozen-lockfile` with "overrides in package.json changed since
// bun.lock was saved", before any of bob runs. This check is host-level: doctor
// reports it whether or not the agent exists.
export const BUN_VERSION_CHECK = "bun version";
export const BUN_PROBE_TIMEOUT_MS = 5_000;

// package.json's packageManager pin, in the form npm writes: "bun@<version>".
const BUN_PACKAGE_MANAGER = /^bun@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/;

// A whole version, the shape `bun --version` prints. Anything else — extra
// text, no version — is an error, not a version.
const BUN_VERSION_OUTPUT = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

// The version in `packageManager`, or undefined when it is absent or not a
// pinned bun. Never throws: a shape doctor cannot parse is a finding, not a
// crash.
export function declaredBunVersion(packageManager: unknown): string | undefined {
  if (typeof packageManager !== "string") return undefined;
  return BUN_PACKAGE_MANAGER.exec(packageManager.trim())?.[1];
}

export type BunProbe = { version: string } | { error: string };

// The installed bun, asked `bun --version` with a fixed argv and no shell. Only
// PATH is passed through. A probe that cannot start, is killed at its timeout,
// or prints nothing or anything that is not a whole version is an { error },
// never a version.
export function probeInstalledBun(pathEnv: string = process.env.PATH ?? ""): BunProbe {
  const res = spawnSync("bun", ["--version"], {
    encoding: "utf8",
    env: { PATH: pathEnv },
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    timeout: BUN_PROBE_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  });
  if (res.error) {
    return { error: (res.error as NodeJS.ErrnoException).code ?? res.error.message };
  }
  if (res.status !== 0) {
    return { error: `'bun --version' exited ${res.status ?? res.signal}` };
  }
  const out = (typeof res.stdout === "string" ? res.stdout : "").trim();
  if (out === "") return { error: "'bun --version' printed nothing" };
  return BUN_VERSION_OUTPUT.test(out)
    ? { version: out }
    : { error: `'bun --version' printed ${JSON.stringify(out)}` };
}

// The `bun version` check: the installed bun against the declared one. Every
// case that is not an exact match FAILS with a named remedy — a declaration
// that is absent, or a package.json that cannot be read, parsed, or is not a
// JSON object, is a finding too, never a silent pass. The declared version's
// remedy is `npx -y bun@<declared> install --frozen-lockfile`, the one the issue
// names, or installing that bun.
export function bunVersionFinding(o: {
  declaration: DeclaredBunVersion;
  probe: BunProbe;
}): DoctorCheck {
  if ("error" in o.declaration) {
    return {
      name: BUN_VERSION_CHECK,
      status: "fail",
      detail: `the bun version bob's lockfile is written with cannot be determined: ${o.declaration.error}`,
      fix: "restore package.json, or reinstall bob, so its packageManager declaration can be read",
    };
  }
  const declared = declaredBunVersion(o.declaration.packageManager);
  if (declared === undefined) {
    return {
      name: BUN_VERSION_CHECK,
      status: "fail",
      detail: `package.json declares packageManager ${
        o.declaration.packageManager === undefined
          ? "not at all"
          : JSON.stringify(o.declaration.packageManager)
      }, so the bun version bob's lockfile is written with cannot be determined`,
      fix: 'set packageManager to "bun@<version>" in package.json (the version CI installs with)',
    };
  }
  if ("error" in o.probe) {
    return {
      name: BUN_VERSION_CHECK,
      status: "fail",
      detail: `the installed bun version could not be determined (${o.probe.error}); the lockfile is written with bun ${declared}, so 'bun install --frozen-lockfile' may fail`,
      fix: `install bun ${declared}, or run 'npx -y bun@${declared} install --frozen-lockfile'`,
    };
  }
  if (o.probe.version !== declared) {
    return {
      name: BUN_VERSION_CHECK,
      status: "fail",
      detail: `bun ${o.probe.version} does not match the declared bun ${declared}; 'bun install --frozen-lockfile' may fail under a version the lockfile was not written with`,
      fix: `run 'npx -y bun@${declared} install --frozen-lockfile', or install bun ${declared}`,
    };
  }
  return {
    name: BUN_VERSION_CHECK,
    status: "ok",
    detail: `bun ${declared} matches packageManager in package.json`,
  };
}

// package.json as read: the packageManager declaration, or the reason it could
// not be read. An unreadable manifest, one that is not JSON, and one that is
// JSON but not an object each keep their own reason — doctor never reports
// them as a declaration that is absent.
export type DeclaredBunVersion = { packageManager: unknown } | { error: string };

// The packageManager a given package.json carries. The default is the
// package.json beside the running module (a checkout or an npm install); a test
// passes its own. Never throws: the read, parse or shape error is returned,
// not swallowed.
export function readDeclaredBunVersion(
  packageJsonPath: string | URL = new URL("../../package.json", import.meta.url),
): DeclaredBunVersion {
  let raw: string;
  try {
    raw = readFileSync(packageJsonPath, "utf8");
  } catch (error) {
    return { error: `package.json could not be read: ${(error as Error).message}` };
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch {
    // The parser's message can quote the file, so it is left out.
    return { error: "package.json could not be parsed: it is not valid JSON" };
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    const shape =
      manifest === null ? "null" : Array.isArray(manifest) ? "an array" : `a ${typeof manifest}`;
    return {
      error: `package.json has an invalid manifest shape: expected a JSON object, got ${shape}`,
    };
  }
  return { packageManager: (manifest as { packageManager?: unknown }).packageManager };
}

export function runDoctor(opts: DoctorOptions): DoctorReport {
  if (!AGENT_NAME.test(opts.name)) {
    throw new Error(`invalid agent name: ${JSON.stringify(opts.name)} (must match ${AGENT_NAME})`);
  }
  const home = opts.homeDir ?? homedir();
  const agentsRoot = opts.agentsRoot ?? join(home, "agents");
  const flairKeysDir = opts.flairKeysDir ?? join(home, ".flair", "keys");
  const agentDir = join(agentsRoot, opts.name);

  const checks: DoctorCheck[] = [];

  // bob#355: the bun the lockfile is written with is host-level, so it is
  // reported before the agent directory — even when the agent does not exist
  // yet. Overridden in tests.
  checks.push(
    bunVersionFinding({
      declaration: readDeclaredBunVersion(),
      probe:
        opts.installedBunVersion !== undefined
          ? { version: opts.installedBunVersion }
          : probeInstalledBun(),
    }),
  );

  // Agent dir — root of everything else. If missing, everything else is moot.
  if (!existsSync(agentDir)) {
    checks.push({
      name: "agent dir",
      status: "fail",
      detail: agentDir,
      fix: `run 'bob onboard ${opts.name} --role <role>' to scaffold`,
    });
    return finalize(opts.name, agentDir, checks);
  }
  checks.push({ name: "agent dir", status: "ok", detail: agentDir });

  // soul.md
  checks.push(
    fileCheck("soul.md", join(agentDir, "soul.md"), {
      onMissing: `re-onboard or copy a role template to ${join(agentDir, "soul.md")}`,
    }),
  );

  // bob.yaml
  checks.push(
    fileCheck("bob.yaml", join(agentDir, "bob.yaml"), {
      onMissing: `re-run 'bob onboard ${opts.name} --force'`,
    }),
  );

  // The role's tool allowlist. pi ignores an unknown tool name SILENTLY, so a
  // bob.yaml carrying a name pi cannot enable (the OpenClaw-era casings bob
  // used to stamp) leaves the agent without a tool its role asked for and says
  // nothing. Report every offender with the fix.
  checks.push(toolAllowlistCheck(join(agentDir, "bob.yaml")));

  // bob#225 (item 4): the context window of bob.yaml's provider.model. A
  // session for that model refuses to start without one (bob does not guess a
  // window; a guess can disagree with the server), at session creation. Report
  // it here during doctor, with the exact line to add.
  checks.push(contextWindowCheck(join(agentDir, "bob.yaml"), opts.registry));

  // bob#579 slice 4: the provider-refusal episode file. Never reads or prints
  // content that did not pass the shared reader.
  checks.push(providerRefusalCheck(agentDir, join(agentDir, "bob.yaml"), opts.registry));

  // bob#605: the refusal of resolveRunConfig, which `bob run` calls before a session.
  checks.push(
    launchConfigCheck({
      ...opts,
      agentsRoot,
      hostRoot: opts.hostRoot ?? join(home, ".bob", "host"),
    }),
  );

  // Launcher — exists + executable
  const launcherPath = join(agentDir, "bin", opts.name);
  if (!existsSync(launcherPath)) {
    checks.push({
      name: "launcher",
      status: "fail",
      detail: launcherPath,
      fix: `re-run 'bob onboard ${opts.name} --force'`,
    });
  } else {
    const mode = statSync(launcherPath).mode & 0o777;
    if ((mode & 0o111) === 0) {
      checks.push({
        name: "launcher",
        status: "fail",
        detail: `${launcherPath} not executable (mode ${mode.toString(8).padStart(3, "0")})`,
        fix: `chmod +x ${launcherPath}`,
      });
    } else {
      checks.push({
        name: "launcher",
        status: "ok",
        detail: `${launcherPath} mode ${mode.toString(8).padStart(3, "0")}`,
      });
    }
  }

  // Ed25519 private key (mode 0600)
  const privKey = join(flairKeysDir, `${opts.name}.key`);
  if (!existsSync(privKey)) {
    checks.push({
      name: "Ed25519 private key",
      status: "fail",
      detail: privKey,
      fix: `re-run 'bob onboard ${opts.name} --force' to regenerate`,
    });
  } else {
    const mode = statSync(privKey).mode & 0o777;
    if (mode !== 0o600) {
      checks.push({
        name: "Ed25519 private key",
        status: "warn",
        detail: `mode ${mode.toString(8).padStart(3, "0")} (should be 600)`,
        fix: `chmod 600 ${privKey}`,
      });
    } else {
      checks.push({ name: "Ed25519 private key", status: "ok", detail: "mode 600" });
    }
  }

  // Ed25519 public key
  checks.push(
    fileCheck("Ed25519 public key", join(flairKeysDir, `${opts.name}.pub`), {
      onMissing: `re-run 'bob onboard ${opts.name} --force'`,
    }),
  );

  // pi-agent auth + models (PR-16a wrote these for exe-dev-gateway provider).
  // If the agent uses a different provider, these files may legitimately
  // not exist — soft check (warn, not fail).
  const piAuth = join(agentDir, ".pi-agent", "auth.json");
  if (existsSync(piAuth)) {
    const mode = statSync(piAuth).mode & 0o777;
    if (mode !== 0o600) {
      checks.push({
        name: "pi auth.json",
        status: "warn",
        detail: `mode ${mode.toString(8).padStart(3, "0")} (should be 600 — contains API key)`,
        fix: `chmod 600 ${piAuth}`,
      });
    } else {
      checks.push({ name: "pi auth.json", status: "ok", detail: "mode 600" });
    }
  } else {
    checks.push({
      name: "pi auth.json",
      status: "skip",
      detail: "not present — fine if you're using a provider that doesn't need it",
    });
  }

  const piModels = join(agentDir, ".pi-agent", "models.json");
  checks.push({
    name: "pi models.json",
    status: existsSync(piModels) ? "ok" : "skip",
    detail: existsSync(piModels)
      ? "present"
      : "not present — fine if using a provider without custom routing",
  });

  const lastRun = readLastRunSummary(join(agentDir, "runs"));
  if (lastRun === undefined) {
    checks.push({ name: "last run", status: "skip", detail: "no run log yet" });
  } else {
    const reason = lastRunOutcomeReason(lastRun.outcome);
    const exit = lastRun.exitCode !== undefined ? ` (exit ${lastRun.exitCode})` : "";
    const ok = lastRun.exitCode === 0;
    checks.push({
      name: "last run",
      status: ok ? "ok" : "warn",
      detail: `${lastRun.file} — ${reason}${exit}`,
      ...(reason === "exploration_budget_exhausted"
        ? {
            fix: "the last run exhausted its exploration budget — give the task an exact edit, or raise run.exploration_budget in bob.yaml (or exploration_budget in the role's role.json)",
          }
        : reason === "no_edit_no_blocked"
          ? {
              fix: "the last run had no verified edit evidence and did not report BLOCKED — give the task an exact edit, or have the run begin its final message with BLOCKED",
            }
          : {}),
    });
  }

  if (lastRun?.repositoryHistoryCheckSkipped) {
    checks.push({
      name: "repository history check",
      status: "warn",
      detail: `skipped: ${lastRun.repositoryHistoryCheckSkipped}`,
    });
  }

  // bob#200: the tps-mail capability. When it is declared its own checks cover
  // the inbox, so the generic inbox check below runs only for an agent without it.
  const bobYamlPath = join(agentDir, "bob.yaml");
  let yamlText: string | undefined;
  let bobYamlReadError: string | undefined;
  try {
    yamlText = readBobYamlText(bobYamlPath);
  } catch (err) {
    bobYamlReadError =
      (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
  }

  if (yamlText !== undefined) {
    let workRoot: string | undefined;
    try {
      workRoot = readWorkRoot(yamlText, home);
    } catch (err) {
      checks.push({
        name: "work root",
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
        fix: `set "work_root" in ${bobYamlPath} to an absolute path to an existing directory, then re-run 'bob doctor ${opts.name}'`,
      });
    }
    if (workRoot !== undefined) {
      try {
        const count = workTreeCandidates(workRoot).length;
        const nearCap = count >= WORK_ROOT_MAX_CHILD_DIRECTORIES - 20;
        checks.push({
          name: "work root",
          status: nearCap ? "warn" : "ok",
          detail: nearCap
            ? `work_root ${workRoot}: ${count} child directories; edit-evidence cap ${WORK_ROOT_MAX_CHILD_DIRECTORIES}`
            : `work_root ${workRoot}`,
          ...(nearCap ? { fix: "remove finished task trees from work_root" } : {}),
        });
      } catch (err) {
        checks.push({
          name: "work root",
          status: "warn",
          detail: `cannot list work_root ${workRoot}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  if (bobYamlReadError !== undefined) {
    // A bob.yaml doctor cannot read is a config error, not a pass: the
    // subscription check cannot be evaluated, so FAIL with the remedy rather
    // than silently skipping it.
    checks.push({
      name: "subscription auth",
      status: "fail",
      detail: `cannot read ${bobYamlPath} (${bobYamlReadError})`,
      fix: `restore or make readable ${bobYamlPath}, then re-run 'bob doctor ${opts.name}'`,
    });
  } else if (yamlText !== undefined) {
    let providerName: string | undefined;
    let providerDeclared = false;
    let providerParseError: string | undefined;
    try {
      // Read provider.name through the session reader; doctor reports strict YAML parse
      // errors and non-scalar `provider.name` refusals (bob#316). Whether a
      // `provider:` block is declared at all is read through the same parser,
      // so a block present without a name is reported (bob#345).
      providerName = declaredProviderName(yamlText);
      providerDeclared = parseBobYamlBlock(yamlText, "provider") !== undefined;
    } catch (err) {
      providerParseError = err instanceof Error ? err.message : String(err);
    }
    if (providerParseError !== undefined) {
      // A provider block doctor cannot parse is a config error, not a pass: the
      // subscription check (and every provider-derived decision) cannot be
      // evaluated, so FAIL with the remedy rather than silently skipping it.
      checks.push({
        name: "subscription auth",
        status: "fail",
        detail: `cannot read the provider block in bob.yaml — ${providerParseError}`,
        fix: `fix the provider block in bob.yaml, then re-run 'bob doctor ${opts.name}'`,
      });
    } else if (providerDeclared && providerName === undefined) {
      // bob#345: a provider block with no provider.name is a config error, not a
      // pass. A session resolves the provider and refuses the document, and the
      // subscription check has no provider to check — so FAIL with the remedy
      // rather than silently skipping, as the unreadable and unparseable cases
      // above do.
      checks.push({
        name: "subscription auth",
        status: "fail",
        detail: `provider.name is not declared in ${bobYamlPath} — a session resolves the provider and refuses this document without it`,
        fix: `add "name: <provider>" under "provider:" in ${bobYamlPath}, then re-run 'bob doctor ${opts.name}'`,
      });
    } else if (providerName !== undefined) {
      let piProvider: string | undefined;
      try {
        piProvider = mapBobProviderToPi(providerName, opts.registry);
      } catch (err) {
        // A provider bob refuses to select (pi's azure or typesafe) is a config
        // error a session refuses too: FAIL with the remedy.
        checks.push({
          name: "subscription auth",
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
          fix: `choose another provider.name in ${bobYamlPath}, then re-run 'bob doctor ${opts.name}'`,
        });
      }
      const row = providerRecord(providerName, opts.registry);
      if (
        piProvider !== undefined &&
        (row === undefined || row.auth.kind === "login") &&
        SUBSCRIPTION_PROVIDERS.has(piProvider)
      ) {
        const sub = subscriptionCredentialCheck({
          name: opts.name,
          provider: piProvider,
          piAgentDir: join(agentDir, ".pi-agent"),
        });
        checks.push(
          sub.status === "ok"
            ? { name: "subscription auth", status: "ok", detail: sub.detail }
            : { name: "subscription auth", status: "fail", detail: sub.detail, fix: sub.fix },
        );
      }
    }
  }
  // bob#246 (web spec v3, slice R1c): when the agent declares the web
  // capability, doctor checks its policy, the two address refusals the issue
  // names, and the fetch path itself — all without network I/O.
  checks.push(...webChecks(yamlText));

  const hostRoot = opts.hostRoot ?? join(home, ".bob", "host");
  const { positionsRoot } = opts;
  const roots = { hostRoot, ...(positionsRoot !== undefined ? { positionsRoot } : {}) };

  // bob#600: a flair.private_memories value that a session with the flair capability refuses.
  checks.push(...privateMemoriesChecks({ name: opts.name, agentDir, yamlText, ...roots }));

  // bob#675: a presence block whose agentId is not the agent's own name.
  checks.push(...presenceIdentityChecks({ name: opts.name, agentDir, yamlText, ...roots }));

  checks.push(
    ...privateAnswersChecks({
      ...{ name: opts.name, yamlText, hostRoot },
    }),
  );

  const mail = tpsMailChecks({
    name: opts.name,
    yamlText,
    home,
    flairKeysDir,
    pathEnv: opts.pathEnv ?? process.env.PATH ?? "",
    tpsProbeTimeoutMs: opts.tpsProbeTimeoutMs ?? TPS_PROBE_TIMEOUT_MS,
    agentDir,
    hostRoot,
    positionsRoot: opts.positionsRoot,
  });
  if (mail.declared) {
    checks.push(...mail.checks);
    return finalize(opts.name, agentDir, checks);
  }
  checks.push(...mail.checks);

  // TPS mail inbox
  const mailDir = join(home, ".tps", "mail", opts.name);
  const newDir = join(mailDir, "new");
  const curDir = join(mailDir, "cur");
  if (!existsSync(mailDir)) {
    checks.push({
      name: "TPS mail inbox",
      status: "warn",
      detail: `${mailDir} not present`,
      fix: `mkdir -p ${newDir} ${curDir}; tps mail provisions on first send`,
    });
  } else {
    const newCount = countFiles(newDir);
    const curCount = countFiles(curDir);
    checks.push({
      name: "TPS mail inbox",
      status: "ok",
      detail: `${mailDir} (new=${newCount} cur=${curCount})`,
    });
  }

  return finalize(opts.name, agentDir, checks);
}

// bob#230: the capabilities that open an INBOUND chat surface. Each is served
// only by the persistent runtime (discord's gateway opens under BOB_PERSISTENT;
// the tps-mail consumer is started by startPersistent).
const INBOUND_CHAT_CAPABILITIES: ReadonlySet<string> = new Set(["discord", "tps-mail"]);

// bob#225 (item 4): the declared context window for bob.yaml's provider.model.
// A session for that model refuses to start without one (requireModelLimits),
// so doctor reports it early, naming the exact line to add. The window is read
// through the reader the resolver uses (readProviderLimits), and provider.model
// through the resolver's own interpretation (declaredProviderModel), so doctor
// and a session agree on what is declared. Only provider.model is checked: a
// `--model` override's provider.models entry is not. Order: an unreadable
// bob.yaml or an unparseable provider: block FAILS first; only a readable file
// whose provider: block parses reaches the model (SKIP when none) and then the
// window (FAIL when none, else OK).
// bob#246 (web spec v3, slice R1c): the checks doctor runs for the web
// capability, when the agent declares it. Nothing here touches the network: the
// fetch health check drives the fetch path's own admission on a loopback
// literal and a public URL and observes the refusal rule, without dispatching.
const WEB_PRIVATE_PROBES: readonly string[] = Object.freeze([
  "127.0.0.1",
  "10.0.0.1",
  "169.254.169.254",
  "100.64.0.1",
]);
const WEB_NAT64_PROBES: readonly string[] = Object.freeze(["64:ff9b::1", "64:ff9b:1::1"]);

export function webChecks(yamlText: string | undefined): DoctorCheck[] {
  if (yamlText === undefined || !readCapabilities(yamlText).includes("web")) return [];
  const checks: DoctorCheck[] = [];

  // Policy: the web: block validates against the shared schema, and the
  // resolved settings are shown.
  let settings: WebSettings | undefined;
  try {
    settings = resolveWebSettings(validateWebConfig(readBlock(yamlText, "web") ?? {}));
  } catch (err) {
    checks.push({
      name: "web policy",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: "fix the web: block in bob.yaml",
    });
  }
  if (settings !== undefined) {
    checks.push({
      name: "web policy",
      status: "ok",
      detail: `allow_http=${settings.allowHttp}, fetch_max_chars=${settings.fetchMaxChars}, fetch_per_turn=${settings.fetchPerTurn}, text_per_turn=${settings.textPerTurn}`,
    });
  }

  // The address policy refuses a known-private address and the NAT64 prefixes.
  const policy = publicUnicastPolicy();
  const allowedPrivate = WEB_PRIVATE_PROBES.filter((address) => policy.classify(address).allowed);
  checks.push(
    allowedPrivate.length === 0
      ? {
          name: "web address refusal",
          status: "ok",
          detail: `refuses ${WEB_PRIVATE_PROBES.join(", ")}`,
        }
      : {
          name: "web address refusal",
          status: "fail",
          detail: `the address policy allows ${allowedPrivate.join(", ")}`,
          fix: "this is a bug in the web address policy; reinstall bob",
        },
  );
  const allowedNat64 = WEB_NAT64_PROBES.filter((address) => policy.classify(address).allowed);
  checks.push(
    allowedNat64.length === 0
      ? {
          name: "web NAT64 refusal",
          status: "ok",
          detail: `refuses ${WEB_NAT64_PROBES.join(", ")}`,
        }
      : {
          name: "web NAT64 refusal",
          status: "fail",
          detail: `the address policy allows ${allowedNat64.join(", ")}`,
          fix: "this is a bug in the web address policy; reinstall bob",
        },
  );

  // Fetch health: the fetch path's admission refuses a loopback literal with the
  // address rule and admits a public URL, without dispatching a request.
  checks.push(webFetchHealth());
  return checks;
}

// An adopted agent's overrides can switch a capability off, and an adopted agent's
// grant can narrow the set further: no session reads the value then. The shared gate
// of the private_memories and presence-identity findings — a finding is only reported
// when the session would actually read the value.
function capabilitySwitchedOff(
  o: { name: string; agentDir: string; yamlText: string; hostRoot: string; positionsRoot?: string },
  capability: string,
): boolean {
  try {
    // An adopted agent's overrides can switch the capability off: no session reads the value then.
    if (!effectiveCapabilities({ ...o }).names.includes(capability)) return true;
  } catch {
    // The agent cannot start, for this value or for another reason. Its overrides still
    // say whether the capability is off. If they cannot be read, the finding stays.
    try {
      if (loadOverrides(o.agentDir)?.disable.capabilities.includes(capability)) return true;
    } catch {}
  }
  return false;
}

// bob#600: flair.private_memories, judged by the function a session's config
// resolution uses. Only a refusal is a finding. A role that cannot be loaded is
// the tool allowlist check's finding.
function privateMemoriesChecks(o: {
  name: string;
  agentDir: string;
  yamlText: string | undefined;
  hostRoot: string;
  positionsRoot?: string;
}): DoctorCheck[] {
  const { yamlText } = o;
  if (yamlText === undefined || !readCapabilities(yamlText).includes("flair")) return [];
  let block: Record<string, unknown>;
  let role: RoleTemplate;
  try {
    block = readBlock(yamlText, "flair") ?? {};
    role = loadRole(readAgentRole(yamlText) as BobRole);
  } catch {
    return [];
  }
  try {
    projectPrivateMemories(block, yamlText, role);
    return [];
  } catch (err) {
    if (capabilitySwitchedOff({ ...o, yamlText }, "flair")) return [];
    return [
      {
        name: "private memories",
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
        fix: "set flair.private_memories: true in bob.yaml, or remove the line",
      },
    ];
  }
}

// bob#675: a presence block whose agentId is not this agent's own name would
// make every heartbeat fail. Only a mismatch is a finding.
function presenceIdentityChecks(o: {
  name: string;
  agentDir: string;
  yamlText: string | undefined;
  hostRoot: string;
  positionsRoot?: string;
}): DoctorCheck[] {
  const { yamlText } = o;
  if (yamlText === undefined || !readCapabilities(yamlText).includes("presence")) return [];
  let block: Record<string, unknown>;
  try {
    block = readBlock(yamlText, "presence") ?? {};
  } catch {
    return [];
  }
  const problem = presenceIdentityProblem(block, o.name);
  if (problem === undefined) return [];
  if (capabilitySwitchedOff({ ...o, yamlText }, "presence")) return [];
  return [
    {
      name: "presence identity",
      status: "fail",
      detail: problem,
      fix: `set presence.agentId: ${o.name} in bob.yaml, or remove the presence capability`,
    },
  ];
}

// bob#478: the answers of `bob talk`, from local files. The settings, the policy and
// how they fit are read with the functions that `bob talk` starts with. With
// neither a `private_answers` block nor a Google policy there is no line.
function privateAnswersChecks(o: {
  name: string;
  yamlText: string | undefined;
  hostRoot: string;
}): DoctorCheck[] {
  const say = (status: CheckStatus, detail: string, fix?: string): DoctorCheck[] => [
    { name: "private answers", status, detail, ...(fix !== undefined ? { fix } : {}) },
  ];
  const onTheMac = `'bob google setup --agent ${o.name} --grant <file>'`;
  const fromYours = "or, on your own computer, 'bob talk --ssh <login>'";
  const setup = `${onTheMac} ${fromYours}`;
  const revoke = `'bob google revoke --agent ${o.name}'`;
  const { yamlText } = o;
  if (yamlText === undefined) return [];
  try {
    const settings = readPrivateAnswers(yamlText);
    const policy = readGooglePolicy(o.hostRoot, o.name);
    if (policy === undefined) {
      return settings
        ? say("skip", `off: the agent has no Google policy; ${setup} can add it`)
        : [];
    }
    if (settings === undefined) {
      return say("skip", "off: bob.yaml has no private_answers block; add one to turn them on");
    }
    sharedNames(policy, settings);
    const { status } = policy;
    if (status !== "active") {
      // Setup refuses while a grant is active or half revoked.
      const again = status === "revoked" ? setup : `${revoke} until it says revoked, then ${setup}`;
      return say("fail", `the Google grant is ${status}`, `run ${again}`);
    }
    if (offeredReadTools(policy.operations).length === 0) {
      return say(
        "fail",
        "the Google grant allows neither events.list nor messages.list with messages.get, so there is nothing to look up",
        `run ${revoke} until it says revoked, add the operations to the grant, run ${setup}`,
      );
    }
    const { program, modelFile } = settings.server ?? {};
    for (const [key, path, mode] of [
      ["program", program, constants.X_OK],
      ["model_file", modelFile, constants.R_OK],
    ] as const) {
      if (path === undefined) continue;
      try {
        if (!statSync(path).isFile()) throw new Error("not a file");
        accessSync(path, mode);
      } catch {
        const why = `private_answers.server: the file of "${key}" is not there, or this account may not use it`;
        return say("fail", why, "correct the path in bob.yaml or the file");
      }
    }
    return say("ok", "set up; doctor checked local files only, bob talk uses the model and Google");
  } catch (err) {
    return say(
      "fail",
      err instanceof Error ? err.message : String(err),
      err instanceof GooglePolicyError
        ? `do what the message says; the revoke command is ${revoke}. Once the file may be removed and the revoke is complete, run ${onTheMac} on macOS with a usable login keychain ${fromYours}`
        : "correct what the message names",
    );
  }
}

function webFetchHealth(): DoctorCheck {
  const name = "web fetch health";
  const policy = { allowHttp: true, ports: WEB_PORTS, address: publicUnicastPolicy() };
  try {
    admitUrl("http://127.0.0.1/", policy);
    return {
      name,
      status: "fail",
      detail: "the fetch path admitted a loopback URL",
      fix: "this is a bug in the web fetch path; reinstall bob",
    };
  } catch (err) {
    if (!isWebFetchError(err) || err.code !== "address") {
      return {
        name,
        status: "fail",
        detail: `the fetch path did not refuse a loopback URL with the address rule (${
          err instanceof Error ? err.message : String(err)
        })`,
        fix: "this is a bug in the web fetch path; reinstall bob",
      };
    }
  }
  try {
    admitUrl("https://example.invalid/", policy);
  } catch (err) {
    return {
      name,
      status: "fail",
      detail: `the fetch path refused a public URL (${
        err instanceof Error ? err.message : String(err)
      })`,
      fix: "this is a bug in the web fetch path; reinstall bob",
    };
  }
  return {
    name,
    status: "ok",
    detail: "the fetch path refuses a loopback literal and admits a public URL (no network I/O)",
  };
}

function launchConfigCheck(opts: DoctorOptions & { agentsRoot: string }): DoctorCheck {
  const name = "launch config";
  const { agentsRoot, hostRoot, positionsRoot, registry } = opts;
  try {
    resolveRunConfig({
      name: opts.name,
      agentsRoot,
      ...(hostRoot !== undefined ? { hostRoot } : {}),
      ...(positionsRoot !== undefined ? { positionsRoot } : {}),
      ...(registry !== undefined ? { registry } : {}),
    });
  } catch (err) {
    return {
      name,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: `correct what the message names, then re-run 'bob doctor ${opts.name}'`,
    };
  }
  return {
    name,
    status: "ok",
    detail: "`bob run` can resolve bob.yaml and, if there is one, the adopted position",
  };
}

function contextWindowCheck(yamlPath: string, registry?: ProviderRegistry): DoctorCheck {
  const name = "provider.context_window";
  let yamlText: string;
  try {
    yamlText = readBobYamlText(yamlPath);
  } catch (err) {
    // A file doctor cannot read is not a window it has checked: FAIL, never SKIP.
    return {
      name,
      status: "fail",
      detail: `${yamlPath} unreadable (${err instanceof Error ? err.message : String(err)}), so the context window cannot be checked`,
      fix: `make ${yamlPath} a regular file this user can read, then re-run bob doctor`,
    };
  }

  let block: ProviderLimitsBlock;
  let model: string | undefined;
  try {
    block = readProviderLimits(yamlText, registry);
    model = declaredProviderModel(yamlText);
  } catch (err) {
    return {
      name,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: "fix the shape of the provider: block in bob.yaml",
    };
  }

  if (model === undefined) {
    // No provider.model to key a window to: a session refuses this bob.yaml for
    // THAT reason (missing provider.model) before any window is read.
    return { name, status: "skip", detail: "no provider.model declared" };
  }
  if (block.contextWindow !== undefined) {
    return { name, status: "ok", detail: `context_window: ${block.contextWindow} for ${model}` };
  }
  return {
    name,
    status: "fail",
    detail: `provider.context_window is not declared for ${model}; a session for ${model} refuses to start without a declared context window`,
    fix: `add "context_window: <tokens>" under "provider:" in ${yamlPath}`,
  };
}

// bob#579 slice 4 (the state half): the provider-refusal episode. A missing
// file is OK; a valid one warns and lists every refused provider with its
// class, since and next try, and says which provider takes the next turn. It
// reads the file through the shared reader and compares it with the providers
// bob.yaml lists. An agent that lists one provider has no next try: bob asks it
// on every turn. Never throws.
function providerRefusalCheck(
  agentDir: string,
  yamlPath: string,
  registry?: ProviderRegistry,
): DoctorCheck {
  const name = "provider refusal";
  const path = join(agentDir, "provider-refusal.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { name, status: "ok", detail: "none recorded" };
    }
    return { name, status: "warn", detail: `${path} is unreadable`, fix: `remove ${path}` };
  }
  const reading = readProviderEpisode(text);
  if (!reading.valid) {
    return { name, status: "warn", detail: `${path} is unreadable`, fix: `remove ${path}` };
  }
  // The providers bob.yaml lists, as the file names them (runtime id and model).
  let listed: string[] | undefined;
  try {
    const yamlText = readBobYamlText(yamlPath);
    const block = readProviderLimits(yamlText, registry);
    const primaryProvider = declaredProviderName(yamlText);
    const primaryModel = declaredProviderModel(yamlText);
    if (primaryProvider !== undefined && primaryModel !== undefined) {
      listed = [
        `${mapBobProviderToPi(primaryProvider, registry)}/${primaryModel}`,
        ...(block.fallbacks ?? []).map(
          (entry) => `${mapBobProviderToPi(entry.name, registry)}/${entry.model}`,
        ),
      ];
    }
  } catch {
    // The check on bob.yaml says what is wrong with it.
  }
  const rows = reading.record.refusals;
  const key = (row: { provider: string; model: string }) => `${row.provider}/${row.model}`;
  const several = listed === undefined || listed.length > 1;
  let turn = "";
  if (listed !== undefined && several) {
    const refused = listed.map((pair) => {
      const row = rows.find((candidate) => key(candidate) === pair);
      return row === undefined ? undefined : { nextTry: new Date(row.nextTry) };
    });
    const next = nextProvider(refused, new Date());
    turn =
      next === undefined
        ? "; no provider can take the next turn"
        : `; next turn: ${listed[next.index]}`;
  }
  const gone = (row: (typeof rows)[0]) => listed !== undefined && !listed.includes(key(row));
  const lines = rows.map((row) => {
    const resets = row.resetsAt === undefined ? "" : `, resets ${row.resetsAt}`;
    const mark = gone(row) ? " (not listed in bob.yaml)" : "";
    return `${key(row)}: ${row.class} since ${row.since}${resets}${several ? `, next try ${row.nextTry}` : ""}${mark}`;
  });
  // By provider, not by model: an agent started with --model runs another model of a
  // listed provider, and a restart keeps the record of that one.
  const dropped = (row: (typeof rows)[0]) =>
    listed?.some((pair) => pair.startsWith(`${row.provider}/`)) !== true;
  let fix = "bob tries the provider again at the next turn";
  if (listed === undefined) {
    fix = "correct bob.yaml first: this check cannot read there which providers the agent has";
  } else if (rows.some((row) => row.class === "payment" && !dropped(row))) {
    fix = "check the billing of the provider account";
  } else if (rows.some(dropped)) {
    fix = "restart the agent: a start drops the record of a provider that bob.yaml does not list";
  } else if (several) {
    fix =
      "a refused provider that bob.yaml lists can take channel and scheduled turns again from its next try on";
  }
  return {
    name,
    status: "warn",
    detail: `${lines.join("; ")}${turn}`,
    fix,
  };
}

// The `tools:` allowlist check. Audits every name in the agent's bob.yaml
// against the tools pi and the blessed capabilities can actually enable, and
// reports a resident agent whose allowlist asks for a tool the resident policy
// drops. NEVER throws: a malformed block or a bad `resident:` value is a FAIL
// with a fix, not a doctor crash (doctor is what you run when something is
// wrong).
function toolAllowlistCheck(yamlPath: string): DoctorCheck {
  const name = "tool allowlist";
  let yamlText: string;
  try {
    yamlText = readBobYamlText(yamlPath);
  } catch {
    return { name, status: "skip", detail: `${yamlPath} unreadable` };
  }

  let block: ToolsBlock | undefined;
  try {
    block = readTools(yamlText);
  } catch (err) {
    return {
      name,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: "fix the shape of the tools: block in bob.yaml",
    };
  }

  // Audit the names before resolving so EVERY offender gets its own fix, rather
  // than the resolver's single throw.
  const declared = [...(block?.allow ?? []), ...(block?.exclude ?? [])];
  const problems = auditToolNames(declared).problems;
  if (problems.length > 0) {
    return {
      name,
      status: "fail",
      detail: `unmapped tool name${problems.length === 1 ? "" : "s"}: ${problems
        .map((p) => p.name)
        .join(", ")}`,
      fix: problems.map((p) => `${p.name}: ${p.hint}`).join("; "),
    };
  }

  try {
    // Validation only — the policy below re-reads it. A non-boolean value is a
    // FAIL with a fix saying so (rather than the resolver's generic hint).
    readResident(yamlText);
  } catch (err) {
    return {
      name,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: "set resident: true or false in bob.yaml",
    };
  }

  if (block?.allow === undefined) {
    // A missing policy is a FAIL, not an "ok, pi's defaults apply": pi's
    // defaults are not something bob.yaml decided, they are the absence of a
    // decision — and a session started on them holds whatever pi ships.
    return {
      name,
      status: "fail",
      detail:
        block === undefined
          ? "no tools: block in bob.yaml — the role's allowlist is missing"
          : "the tools: block declares no allow: list",
      fix: 'declare the role\'s allowlist: "tools:" with "allow:" (an explicit empty list means no tools)',
    };
  }

  // The FULL resolution — role.json as the ceiling, bob.yaml narrowing it, the
  // resident policy on top — i.e. the same call every launch path makes. So
  // doctor fails on exactly what a session would refuse: an allowlist that
  // widens past the role, a role bob cannot read, a name pi cannot enable.
  let policy: ToolPolicy;
  try {
    policy = resolveAgentToolPolicy(yamlText);
  } catch (err) {
    return {
      name,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: "fix the tools: block (or the agent.role it widens past) in bob.yaml",
    };
  }
  // A name can be real in bob's catalog and still not exist for THIS agent: pi
  // enables only the tools the loaded capabilities register, and the session
  // REFUSES an allowlisted name that nothing provides, at load. Report that
  // here, before any session, naming the capability to declare — otherwise
  // doctor says OK for a config whose next run fails.
  //
  // BEFORE the resident-drop warning below: a resident agent can trip both, and
  // the missing capability is the FAILURE (it stops the session) while the drop
  // is a warning. Reporting the warning first would bury it. And a name the
  // denylist removes is absent ON PURPOSE — the session audit skips those, so
  // this check must too, or a valid narrowed policy fails doctor.
  const declaredCapabilities = new Set(readCapabilities(yamlText));
  const excludedTools = new Set(policy.excludeTools);
  const missingByCapability = new Map<string, string[]>();
  for (const tool of policy.tools) {
    if (excludedTools.has(tool)) continue;
    const capability = capabilityForTool(tool);
    if (capability === undefined || declaredCapabilities.has(capability)) continue;
    const names = missingByCapability.get(capability) ?? [];
    names.push(tool);
    missingByCapability.set(capability, names);
  }
  if (missingByCapability.size > 0) {
    const summary = [...missingByCapability]
      .map(([capability, tools]) => `${capability} (${tools.join(", ")})`)
      .join(", ");
    return {
      name,
      status: "fail",
      detail: `allowlisted tool${policy.tools.length === 1 ? "" : "s"} from a capability this agent does not declare: ${summary}`,
      fix: `declare it in bob.yaml (capabilities:) and configure its block — a session refuses an allowlisted tool nothing provides — or drop ${[...missingByCapability.values()].flat().join(", ")} from tools.allow`,
    };
  }

  // bob#356: a declared capability can still not register an allowlisted tool
  // under its CONFIG (reachy's body tools under `profile: voice`). The session
  // refuses that at load; report it here first, naming the setting.
  const configured: Array<{
    name: string;
    manifest: NonNullable<ReturnType<typeof lookupCapability>>["manifest"];
    config: Record<string, unknown>;
  }> = [];
  for (const capability of declaredCapabilities) {
    const entry = lookupCapability(capability);
    if (!entry?.manifest.provides?.toolsByConfig) continue;
    let config: Record<string, unknown> = {};
    try {
      config = readBlock(yamlText, capability) ?? {};
    } catch {
      continue; // the config check reports an unreadable block
    }
    configured.push({ name: capability, manifest: entry.manifest, config });
  }
  const unregistered = conditionalToolRefusals(policy, configured);
  if (unregistered.length > 0) {
    return {
      name,
      status: "fail",
      detail: `allowlisted tool${unregistered.length === 1 ? "" : "s"} the configured capability does not register: ${unregistered.join("; ")}`,
      fix: "drop the tool from tools.allow, or change the capability's setting (for reachy: profile: reachy registers the body tools)",
    };
  }

  // bob#230: judge residency as the SERVICE runs it. An inbound chat surface
  // (discord's gateway, the tps-mail consumer) is served only by the persistent
  // runtime, and the persistent runtime is resident whether or not bob.yaml
  // says `resident: true` (persistent.ts resolves with persistent: true). So a
  // chat-facing agent is checked against the policy its service holds.
  const chat = [...declaredCapabilities].filter((c) => INBOUND_CHAT_CAPABILITIES.has(c));
  const persistentService = chat.length > 0 && !policy.resident;
  let servicePolicy = policy;
  if (persistentService) {
    try {
      servicePolicy = resolveAgentToolPolicy(yamlText, { persistent: true });
    } catch (err) {
      return {
        name,
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
        fix: "fix the tools: block (or the agent.role it widens past) in bob.yaml",
      };
    }
  }
  const residency = persistentService
    ? `the persistent service (resident by definition; it serves ${chat.join(", ")})`
    : "resident: true";

  // Every warning that applies is reported — none returns before another is
  // checked, so a dropped writer tool cannot hide the read-and-chat warning.
  const warnings: Array<{ detail: string; fix: string }> = [];

  const dropped = residentDroppedTools(servicePolicy);
  if (dropped.length > 0) {
    // The grant lives in the ROLE (roles/<role>/role.json), not in bob.yaml:
    // bob.yaml may only narrow the role's list, so setting
    // tools.allowResidentShell: true there would widen past the role and be
    // refused at load. Name the file the permission is actually in — and when
    // bob.yaml ALSO carries an explicit denial, name it too: the resolver keeps
    // the agent's explicit `false`, so granting it in the role alone would
    // still leave the tools dropped.
    const role = readAgentRole(yamlText) ?? "<role>";
    const denial = block.allowResidentShell === false;
    warnings.push({
      detail: `${residency} drops ${dropped.join(", ")}, which the role allows`,
      fix: denial
        ? `grant it in roles/${role}/role.json (tools.allowResidentShell: true) AND remove tools.allowResidentShell: false from bob.yaml — the grant lives in the role, and bob.yaml may only narrow it, but the explicit false in bob.yaml denies the grant even once the role gives it — or drop ${dropped.join(", ")} from tools.allow`
        : `set tools.allowResidentShell: true in roles/${role}/role.json — the grant lives in the role, and bob.yaml may only narrow the role, so it cannot grant this — or drop ${dropped.join(", ")} from tools.allow`,
    });
  }

  // bob#244: the egress (web) tools have their own grant. The shell grant does
  // not cover them, so this warning recommends allowResidentWeb as the grant
  // and names allowResidentShell only to say that it does not cover web.
  const droppedWeb = residentDroppedWebTools(servicePolicy);
  if (droppedWeb.length > 0) {
    const role = readAgentRole(yamlText) ?? "<role>";
    const denial = block.allowResidentWeb === false;
    // A dropped web tool that bob.yaml ALSO excludes explicitly stays excluded
    // after the grant: the remedy says to remove it from tools.exclude too.
    const declaredExclusions = new Set((block.exclude ?? []).map((name) => name.trim()));
    const explicit = droppedWeb.filter((tool) => declaredExclusions.has(tool));
    const grant = denial
      ? `grant it in roles/${role}/role.json (tools.allowResidentWeb: true) AND remove tools.allowResidentWeb: false from bob.yaml — the grant lives in the role, bob.yaml may only narrow it, and the explicit false in bob.yaml denies it; tools.allowResidentShell does not cover web`
      : `set tools.allowResidentWeb: true in roles/${role}/role.json — the grant lives in the role, bob.yaml may only narrow it, and tools.allowResidentShell does not cover web`;
    const alsoExcluded =
      explicit.length > 0
        ? `; ${explicit.join(", ")} ${explicit.length === 1 ? "is" : "are"} also in tools.exclude, which the grant does not undo, so remove ${explicit.length === 1 ? "it" : "them"} from tools.exclude in bob.yaml as well`
        : "";
    warnings.push({
      detail: `${residency} drops ${droppedWeb.join(", ")}, which the role allows (web tools need their own resident grant)`,
      fix: `${grant}${alsoExcluded} — or drop ${droppedWeb.join(", ")} from tools.allow`,
    });
  }

  // bob#230: a resident agent that holds `read` alongside an inbound chat
  // surface (discord, tps-mail) keeps a file-read reach while it answers mail or
  // channel messages. read is now confined to the workspace and refuses the
  // agent's credentials, but a chat-facing resident role rarely needs any
  // file-read reach — warn so keeping it is a decision, not an accident.
  if (
    servicePolicy.resident &&
    chat.length > 0 &&
    servicePolicy.tools.includes("read") &&
    !servicePolicy.excludeTools.includes("read")
  ) {
    warnings.push({
      detail: `${residency} holds read alongside an inbound chat capability (${chat.join(", ")}); read is confined to the workspace, but a chat-facing resident role usually needs no file-read reach`,
      fix: `drop read from tools.allow, or remove the chat capability (${chat.join(", ")})`,
    });
  }

  if (warnings.length > 0) {
    return {
      name,
      status: "warn",
      detail: warnings.map((w) => w.detail).join("; AND "),
      fix: warnings.map((w) => w.fix).join("; AND "),
    };
  }

  return {
    name,
    status: "ok",
    detail: `${block.allow.length} name${block.allow.length === 1 ? "" : "s"}: ${block.allow.join(", ")}`,
  };
}

// ─── tps-mail (bob#200) ─────────────────────────────────────────────────────

// Does bob.yaml carry the legacy `channels: tps_mail:` block onboard used to
// scaffold? Nothing reads it, so an agent carrying it LOOKS mail-capable.
function declaresLegacyTpsMailChannel(yamlText: string): boolean {
  let inChannels = false;
  for (const line of yamlText.split(/\r?\n/)) {
    if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
      inChannels = /^channels\s*:/.test(line);
      continue;
    }
    if (inChannels && /^\s+tps_mail\s*:/.test(line)) return true;
  }
  return false;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Is this host somewhere TPS delivers mail to (#134)? A joined branch holds the
// office's host record (identity/host.json, written by `tps branch init`) and
// runs the branch daemon; an office host holds its own host identity
// (identity/host.seed). Neither: mail sent from another host never arrives.
function deliveryTargetCheck(tpsRoot: string): DoctorCheck {
  const name = "tps-mail delivery";
  const identityDir = join(tpsRoot, "identity");
  if (existsSync(join(identityDir, "host.json"))) {
    let running = false;
    try {
      const raw = readFileSync(join(tpsRoot, "branch.pid"), "utf8").trim();
      running = /^[0-9]+$/.test(raw) && pidAlive(Number(raw));
    } catch {
      running = false;
    }
    return running
      ? { name, status: "ok", detail: "joined TPS branch; the branch daemon is running" }
      : {
          name,
          status: "warn",
          detail:
            "joined TPS branch, but the branch daemon is not running (branch.pid) — mail from the office is not delivered until it is",
          fix: "tps branch start",
        };
  }
  if (["host.seed", "host.pub", "host.key"].some((f) => existsSync(join(identityDir, f)))) {
    return { name, status: "ok", detail: "TPS office host (mail is delivered locally)" };
  }
  return {
    name,
    status: "fail",
    detail: `this host is not a TPS delivery target — no joined branch (${join(identityDir, "host.json")}) and no office identity (${join(identityDir, "host.seed")}), so mail sent from another host never arrives (#134)`,
    fix: "join this host to the office as a branch: 'tps branch init' here, then 'tps office join <name> <token>' on the office host",
  };
}

// What is wrong with the replied/ entry itself: "absent" when there is none,
// undefined when it is (or links to) a directory, else the problem.
function repliedEntryProblem(path: string): string | undefined {
  let link: ReturnType<typeof lstatSync>;
  try {
    link = lstatSync(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : String(err);
  }
  let target: ReturnType<typeof statSync>;
  try {
    target = statSync(path);
  } catch {
    return link.isSymbolicLink() ? "a broken symlink" : "unreadable";
  }
  return target.isDirectory() ? undefined : "not a directory";
}

// Can this directory be fsynced? undefined when it can; the error code when not.
function directoryFsyncProblem(dir: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
    return undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function findOnPath(bin: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, bin);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

// ─── The reply contract ─────────────────────────────────────────────────────
//
// bob sends every reply as `tps mail send <to> --stdin --reply-to <messageId>`
// (reply.ts). A tps that does not take those flags — @tpsdev-ai/cli 0.7.0 and
// older; the contract landed with tpsdev-ai/cli#431 — fails every reply
// closed, so an agent that passes every other check would still look
// mail-capable and never answer. Doctor asks the CLI itself: `tps mail --help`
// prints its mail usage and exits without acting, and a CLI that takes the
// contract names both flags there.
//
// An unknown answer never passes: a probe that cannot start, is killed at its
// timeout, exits non-zero, or prints neither flag is a FAIL naming what it saw.
// The probe runs with a fixed argv, no shell, and an environment of PATH and
// HOME only, so no ambient variable reaches the child.
export const TPS_PROBE_TIMEOUT_MS = 10_000;
export const TPS_REPLY_CONTRACT_FLAGS = ["--stdin", "--reply-to"] as const;

export function tpsReplyContractProblem(
  tps: string,
  o: { pathEnv: string; home: string; timeoutMs: number },
): string | undefined {
  const res = spawnSync(tps, ["mail", "--help"], {
    encoding: "utf8",
    env: { PATH: o.pathEnv, HOME: o.home },
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    timeout: o.timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024,
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code ?? res.error.message;
    return code === "ETIMEDOUT"
      ? `'${tps} mail --help' did not finish within ${o.timeoutMs}ms`
      : `'${tps} mail --help' could not be run (${code})`;
  }
  if (res.status !== 0) {
    return `'${tps} mail --help' exited ${res.status ?? res.signal}`;
  }
  const usage = typeof res.stdout === "string" ? res.stdout : "";
  const missing = TPS_REPLY_CONTRACT_FLAGS.filter((flag) => !usage.includes(flag));
  if (missing.length > 0) {
    return `${tps} does not take 'mail send --stdin --reply-to' (its mail usage names no ${missing.join(" or ")}), so every reply would fail closed`;
  }
  return undefined;
}

function countRefusedByReason(refusedDir: string): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!existsSync(refusedDir)) return counts;
  let names: string[];
  try {
    names = readdirSync(refusedDir);
  } catch {
    return counts;
  }
  for (const f of names) {
    if (!f.endsWith(".json")) continue;
    let reason = "unknown";
    try {
      const m = /^reason:\s*(\S+)/m.exec(readFileSync(join(refusedDir, `${f}.reason`), "utf8"));
      if (m) reason = m[1];
    } catch {
      // a refused record with no sidecar still counts
    }
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return counts;
}

function countJson(dir: string): number {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

function summarize(counts: Record<string, number>): string {
  const parts = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function sum(counts: Record<string, number> | undefined): number {
  return Object.values(counts ?? {}).reduce((a, b) => a + (typeof b === "number" ? b : 0), 0);
}

function tpsMailChecks(o: {
  name: string;
  yamlText: string | undefined;
  home: string;
  flairKeysDir: string;
  pathEnv: string;
  tpsProbeTimeoutMs: number;
  agentDir: string;
  hostRoot: string;
  positionsRoot?: string;
}): { declared: boolean; checks: DoctorCheck[] } {
  if (o.yamlText === undefined) return { declared: false, checks: [] };
  let capabilities: string[];
  try {
    capabilities = readCapabilities(o.yamlText);
  } catch {
    capabilities = [];
  }
  const declared = capabilities.includes(TPS_MAIL_CAPABILITY);

  // The EFFECTIVE set — what the persistent runtime actually starts (Gauge
  // round 6, blocker 4). An adopted agent's grant or a local override can
  // remove tps-mail that bob.yaml declares; doctor then says so rather than
  // passing checks for a consumer that will never run.
  let effective: ReturnType<typeof effectiveCapabilities>;
  try {
    effective = effectiveCapabilities({
      name: o.name,
      agentDir: o.agentDir,
      yamlText: o.yamlText,
      hostRoot: o.hostRoot,
      ...(o.positionsRoot !== undefined ? { positionsRoot: o.positionsRoot } : {}),
    });
  } catch (err) {
    if (!declared) return { declared: false, checks: [] };
    return {
      declared: true,
      checks: [
        {
          name: "tps-mail",
          status: "fail",
          detail: `the agent's effective capabilities cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
          fix: "fix the agent's position grant / overrides (bob position diff) so the runtime can resolve it",
        },
      ],
    };
  }
  const enabled = effective.names.includes(TPS_MAIL_CAPABILITY);
  if (declared && !enabled) {
    return {
      declared: true,
      checks: [
        {
          name: "tps-mail",
          status: "warn",
          detail: `DISABLED — bob.yaml declares tps-mail, but it is not in this agent's effective capabilities (${effective.adopted ? "its position grant does not permit it, or a local override disables it" : "it did not resolve"}); the runtime starts no mail consumer, so mail to ${o.name} is not answered`,
          fix: "enable tps-mail through the agent's position (bob position diff shows what the grant and overrides allow), or remove it from capabilities:",
        },
      ],
    };
  }
  if (!enabled) {
    if (!declaresLegacyTpsMailChannel(o.yamlText)) return { declared: false, checks: [] };
    return {
      declared: false,
      checks: [
        {
          name: "tps-mail",
          status: "fail",
          detail:
            "bob.yaml declares channels.tps_mail, but nothing consumes it — the agent looks mail-capable and is not",
          fix: "declare the tps-mail capability (add tps-mail to capabilities: and a tps-mail: block with inbox: and senders:), or delete channels.tps_mail",
        },
      ],
    };
  }

  const checks: DoctorCheck[] = [];
  let config: TpsMailCapabilityConfig;
  try {
    config = validateTpsMailConfig(
      effective.adopted
        ? (effective.configs[TPS_MAIL_CAPABILITY] ?? {})
        : (readBlock(o.yamlText, TPS_MAIL_CAPABILITY) ?? {}),
    );
  } catch (err) {
    checks.push({
      name: "tps-mail config",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: "give the tps-mail: block inbox: and a non-empty senders: list of exact TPS agent ids — with no allow-list the capability refuses to load",
    });
    return { declared, checks };
  }
  checks.push({
    name: "tps-mail config",
    status: "ok",
    detail: `${config.senders.length} allow-listed sender${config.senders.length === 1 ? "" : "s"}: ${config.senders.join(", ")} (each is granted this agent's read scope)`,
  });

  let identity: TpsMailIdentity | undefined;
  try {
    identity = readTpsMailIdentity(o.yamlText);
    checks.push({
      name: "tps-mail identity",
      status: "ok",
      detail: `signs as ${identity.agentId}`,
    });
  } catch (err) {
    checks.push({
      name: "tps-mail identity",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: "add the flair: block (url, agentId, keyFile) — re-run 'bob onboard <name> --force' without --no-flair",
    });
  }

  const inbox = expandHome(config.inbox, o.home);
  if (!existsSync(join(inbox, "new"))) {
    checks.push({
      name: "tps-mail inbox",
      status: "fail",
      detail: `${join(inbox, "new")} not present`,
      fix: `point tps-mail.inbox at the agent's TPS inbox, or create it: mkdir -p ${join(inbox, "new")} ${join(inbox, "cur")}`,
    });
  } else {
    // replied/ markers must be durable before any ack, and that needs fsync on
    // THE replied/ DIRECTORY itself (Gauge round 6, blocker 1): it can be a
    // mount or a symlink onto another filesystem. Before the consumer has
    // created it, the inbox root is where it will be created.
    // The ACTUAL entry, not followed: a broken symlink or a non-directory is a
    // failure; only a genuinely absent entry falls back to the inbox root.
    const repliedDir = join(inbox, "replied");
    const entry = repliedEntryProblem(repliedDir);
    const probed = entry === "absent" ? inbox : repliedDir;
    const durability =
      entry === "absent" || entry === undefined ? directoryFsyncProblem(probed) : entry;
    checks.push(
      durability === undefined
        ? {
            name: "tps-mail inbox",
            status: "ok",
            detail: `${inbox} (${probed === repliedDir ? "replied/" : "inbox root; replied/ not created yet"} can fsync a directory)`,
          }
        : {
            name: "tps-mail inbox",
            status: "fail",
            detail: `${probed}: cannot fsync the directory (${durability}), so replied/ markers cannot be made durable and no mail would ever be acked`,
            fix: "put the tps-mail inbox's replied/ directory on a filesystem that supports fsync on a directory",
          },
    );
  }

  checks.push(deliveryTargetCheck(join(o.home, ".tps")));

  const tps = findOnPath("tps", o.pathEnv);
  if (!tps) {
    checks.push({
      name: "tps-mail reply transport",
      status: "fail",
      detail: "the tps CLI is not on PATH — replies are sent with 'tps mail send'",
      fix: "install @tpsdev-ai/cli, and make sure the service unit's PATH reaches it",
    });
  } else if (identity && !existsSync(join(o.flairKeysDir, `${identity.agentId}.key`))) {
    checks.push({
      name: "tps-mail reply transport",
      status: "fail",
      detail: `no signing key at ${join(o.flairKeysDir, `${identity.agentId}.key`)} — the tps CLI would send replies unsigned, and recipients dead-letter those`,
      fix: `provision the agent's Flair key at ${join(o.flairKeysDir, `${identity.agentId}.key`)}`,
    });
  } else {
    checks.push({ name: "tps-mail reply transport", status: "ok", detail: tps });
  }
  if (tps) {
    const problem = tpsReplyContractProblem(tps, {
      pathEnv: o.pathEnv,
      home: o.home,
      timeoutMs: o.tpsProbeTimeoutMs,
    });
    checks.push(
      problem === undefined
        ? {
            name: "tps-mail reply contract",
            status: "ok",
            detail: `${tps} takes 'mail send --stdin --reply-to'`,
          }
        : {
            name: "tps-mail reply contract",
            status: "fail",
            detail: problem,
            fix: "install an @tpsdev-ai/cli release that includes tpsdev-ai/cli#431 ('tps mail send --stdin --reply-to'); 0.7.0 and older do not take it",
          },
    );
  }

  // Activity: refused per reason (durable, from refused/), what is waiting,
  // and the running consumer's failure counters.
  const refused = countRefusedByReason(join(inbox, "refused"));
  let stats:
    | {
        replied?: number;
        noReply?: number;
        dispatchFailed?: number;
        timeouts?: number;
        replyFailed?: Record<string, number>;
        verifyUnavailable?: number;
        markerFailed?: number;
        markerReadFailed?: number;
        reapExhausted?: number;
        resultCollectedAfterReapExhausted?: number;
      }
    | undefined;
  try {
    stats = JSON.parse(readFileSync(tpsMailStatsPath(o.home, o.name), "utf8"));
  } catch {
    stats = undefined;
  }
  const refusedTotal = sum(refused);
  // Mail held for a human (held/ + .reason), by reason: never answered.
  const held = countRefusedByReason(join(inbox, "held"));
  const heldTotal = sum(held);
  const pending = countJson(join(inbox, "new"));
  const reasons = Object.fromEntries(REFUSAL_REASONS.map((r) => [r, refused[r] ?? 0]));
  for (const [k, n] of Object.entries(refused)) if (!(k in reasons)) reasons[k] = n;
  const parts = [
    `new=${pending} cur=${countJson(join(inbox, "cur"))} refused=${refusedTotal}${summarize(reasons)} held for inspection=${heldTotal}${summarize(held)}`,
  ];
  let failing = heldTotal > 0;
  if (stats) {
    const replyFailed = sum(stats.replyFailed);
    parts.push(
      `this run: replied=${stats.replied ?? 0} no-reply=${stats.noReply ?? 0} dispatch failures=${stats.dispatchFailed ?? 0} (timeouts ${stats.timeouts ?? 0}) reply failures=${replyFailed}${summarize(stats.replyFailed ?? {})} verify unavailable=${stats.verifyUnavailable ?? 0} marker failures=${stats.markerFailed ?? 0} marker read failures=${stats.markerReadFailed ?? 0} reap exhausted=${stats.reapExhausted ?? 0} result collected after reap exhaustion=${stats.resultCollectedAfterReapExhausted ?? 0}`,
    );
    failing =
      failing ||
      (stats.dispatchFailed ?? 0) > 0 ||
      replyFailed > 0 ||
      (stats.verifyUnavailable ?? 0) > 0 ||
      (stats.markerFailed ?? 0) > 0 ||
      (stats.markerReadFailed ?? 0) > 0 ||
      (stats.reapExhausted ?? 0) > 0 ||
      (stats.resultCollectedAfterReapExhausted ?? 0) > 0;
  } else {
    parts.push("no consumer stats yet (the persistent runtime writes them)");
  }
  checks.push({
    name: "tps-mail activity",
    status: failing ? "warn" : "ok",
    detail: parts.join("; "),
    ...(failing
      ? {
          fix: "read the runtime log's tps-mail: lines — a failed mail stays in new/ and is retried with backoff; a HELD mail (held/<file>.reason) needs a human",
        }
      : {}),
  });
  return { declared, checks };
}

function fileCheck(name: string, path: string, opts: { onMissing: string }): DoctorCheck {
  if (!existsSync(path)) {
    return { name, status: "fail", detail: path, fix: opts.onMissing };
  }
  // Reject symlinks-to-nowhere by stat'ing the resolved target.
  try {
    statSync(path);
    return { name, status: "ok", detail: path };
  } catch (err: unknown) {
    return {
      name,
      status: "fail",
      detail: `${path} unreadable: ${err instanceof Error ? err.message : String(err)}`,
      fix: opts.onMissing,
    };
  }
}

function countFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  try {
    return readdirSync(dir).length;
  } catch {
    return 0;
  }
}

// bob#279: the last run log in a runs/ directory (newest by mtime), and the
// outcome it recorded, for doctor's last-run line. It reads the tail BACKWARD in
// fixed chunks and stops once it has found both the last `outcome` field and
// the last `done` record — or when the scan reaches RUN_LOG_SCAN_MAX_BYTES — so
// a huge log is not read whole. Returns undefined when there is no runs
// directory or no log.
export function readLastRunSummary(
  runsDir: string,
):
  | { file: string; outcome?: unknown; exitCode?: number; repositoryHistoryCheckSkipped?: string }
  | undefined {
  let names: string[];
  try {
    names = readdirSync(runsDir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return undefined;
  }
  if (names.length === 0) return undefined;
  let newest: { name: string; mtimeMs: number; size: number; fd: number } | undefined;
  for (const name of names) {
    let fd: number | undefined;
    try {
      // O_NONBLOCK so the OPEN cannot block: a runs/*.jsonl that is a FIFO, or a
      // symlink to one, would otherwise hang doctor before it can be inspected.
      // The type is then read off the OPENED descriptor, so only a regular file
      // is scanned — reading a FIFO's descriptor would block as well.
      fd = openSync(join(runsDir, name), constants.O_RDONLY | constants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (st.isFile() && (newest === undefined || st.mtimeMs > newest.mtimeMs)) {
        if (newest !== undefined) closeSync(newest.fd);
        newest = { name, mtimeMs: st.mtimeMs, size: st.size, fd };
        fd = undefined;
      }
    } catch {
      // A log that vanished or cannot be opened or inspected is skipped, not guessed at.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  if (newest === undefined) return undefined;
  try {
    const { outcome, exitCode, repositoryHistoryCheckSkipped } = scanRunLogTail(
      newest.fd,
      newest.size,
      {
        outcome: false,
        exitCode: false,
      },
    );
    return {
      file: newest.name,
      ...(outcome !== undefined ? { outcome } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(repositoryHistoryCheckSkipped ? { repositoryHistoryCheckSkipped } : {}),
    };
  } finally {
    closeSync(newest.fd);
  }
}

// How much of a run log the backward scan reads before giving up.
const RUN_LOG_SCAN_CHUNK_BYTES = 64 * 1024;
const RUN_LOG_SCAN_MAX_BYTES = 8 * 1024 * 1024;

// Read a JSONL run log from the END in fixed chunks, returning the last
// `outcome` field and the last `done.exitCode`, or undefined for either not
// found within the bound. A record is one line (JSON.stringify escapes
// newlines), so a line is parsed only when it is whole. Chunks are joined and
// split as RAW BYTES, never as a decoded string, so a multibyte character split
// across a chunk boundary is reassembled before it is decoded (bob#281): a JSON
// line never holds a raw newline byte, and a UTF-8 continuation byte is never
// one, so the newline byte is an exact separator. A line split by a boundary is
// carried into the next (earlier) chunk; at offset 0 there is no earlier chunk,
// so the bytes before the first newline are a whole line (the file begins
// there) and the FIRST line is parsed too (bob#281).
function scanRunLogTail(
  fd: number,
  size: number,
  want: { outcome: boolean; exitCode: boolean },
): { outcome?: unknown; exitCode?: number; repositoryHistoryCheckSkipped?: string } {
  let outcome: unknown;
  let exitCode: number | undefined;
  let repositoryHistoryCheckSkipped: string | undefined;
  try {
    let end = size;
    let scanned = 0;
    // The head of a line whose tail is in the chunk already read, as raw bytes.
    let carry = Buffer.alloc(0);
    while (end > 0 && scanned < RUN_LOG_SCAN_MAX_BYTES) {
      const start = Math.max(0, end - RUN_LOG_SCAN_CHUNK_BYTES);
      const len = end - start;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, buf, 0, len, start);
      scanned += bytesRead;
      const chunk = Buffer.concat([buf.subarray(0, bytesRead), carry]);
      // The byte ranges between newlines, in file order. The last is the tail
      // after the final newline: a whole line when the file ends there, else the
      // head of a line the carried tail completes.
      const parts: Array<{ from: number; to: number }> = [];
      let from = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] === 0x0a) {
          parts.push({ from, to: i });
          from = i + 1;
        }
      }
      parts.push({ from, to: chunk.length });
      if (start === 0) {
        // The file begins here, so the leading fragment is a whole line too.
        carry = Buffer.alloc(0);
      } else {
        // It continues into an earlier chunk: carry it, unread, as bytes.
        carry = chunk.subarray(parts[0].from, parts[0].to);
        parts.shift();
      }
      for (let i = parts.length - 1; i >= 0; i--) {
        const line = chunk.subarray(parts[i].from, parts[i].to).toString("utf8").trim();
        if (line === "") continue;
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (record === null || typeof record !== "object") continue;
        if (!want.outcome && "outcome" in record) {
          outcome = record.outcome;
          want.outcome = true;
        }
        if (!want.exitCode && record.done === true && typeof record.exitCode === "number") {
          exitCode = record.exitCode;
          if (typeof record.repositoryHistoryCheckSkipped === "string")
            repositoryHistoryCheckSkipped = record.repositoryHistoryCheckSkipped;
          want.exitCode = true;
        }
        if (want.outcome && want.exitCode)
          return { outcome, exitCode, repositoryHistoryCheckSkipped };
      }
      end = start;
    }
  } catch {
    // Doctor is diagnostic: a log that becomes unreadable yields what was
    // already found (usually nothing) instead of making the command fail.
  }
  return { outcome, exitCode, repositoryHistoryCheckSkipped };
}

export function lastRunOutcomeReason(outcome: unknown): string {
  if (outcome !== null && typeof outcome === "object" && "reason" in outcome) {
    const reason = (outcome as { reason?: unknown }).reason;
    if (typeof reason === "string" && reason.length > 0) return reason;
  }
  return "no outcome recorded";
}

function finalize(name: string, agentDir: string, checks: DoctorCheck[]): DoctorReport {
  const summary = { ok: 0, fail: 0, skip: 0, warn: 0 };
  for (const c of checks) summary[c.status] += 1;
  return { agent: name, agentDir, checks, summary };
}

// Render a DoctorReport into a multi-line string for terminal output.
export function formatReport(report: DoctorReport): string {
  const lines: string[] = [`[bob doctor ${report.agent}]`];
  const nameWidth = Math.max(...report.checks.map((c) => c.name.length));
  for (const c of report.checks) {
    const tag = ({ ok: "OK", fail: "FAIL", skip: "SKIP", warn: "WARN" } as const)[c.status];
    const padded = c.name.padEnd(nameWidth);
    lines.push(`  ${padded}  ${tag}${c.detail ? ` — ${c.detail}` : ""}`);
    if (c.fix) {
      lines.push(`  ${" ".repeat(nameWidth)}        fix: ${c.fix}`);
    }
  }
  const { ok, fail, skip, warn } = report.summary;
  if (fail > 0) {
    lines.push("");
    lines.push(`  ${fail} of ${ok + fail + skip + warn} checks FAILING. See above for fixes.`);
  } else if (warn > 0) {
    lines.push("");
    lines.push(`  ${warn} warning${warn > 1 ? "s" : ""}, but no hard failures.`);
  } else {
    lines.push("");
    lines.push("  All green.");
  }
  return lines.join("\n");
}
