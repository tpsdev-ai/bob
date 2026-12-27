// `bob align` interactive flow.
//
// Counterpart to `runOnboard`: instead of an initial hiring interview,
// this is a recurring "what's changed?" check-in for an already-formed
// agent. The agent reads its own current soul.md and the human surfaces
// drift, new constraints, or fresh signal; the agent rewrites soul.md.
//
// Same session shape as onboard — bob's factory through pi's InteractiveMode,
// under the fixed setup policy (read + write_soul) — and the same soul.md
// hash-before/after test of whether the alignment actually produced a persona
// update. `write_soul` is bob's own tool (write-soul.ts): it takes content only,
// and its one target is the soul.md of the agent the session runs as (bob#204).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readBuildInfo } from "./build-info.js";
import type { SessionRunner } from "./onboard.js";
import { type ProviderRegistry, providerRecord } from "./provider-registry.js";
import { mapBobProviderToPi, type RunSessionConfig, resolveRunConfig } from "./run.js";
import { runInteractiveSession, SETUP_TOOL_POLICY } from "./session.js";
import { TrailRecorder } from "./trail/record.js";
import { bindSetupSoulTarget } from "./write-soul.js";

// Same path-traversal + prompt-injection defense as runOnboard.
const AGENT_NAME = /^[a-z0-9-]+$/;

export interface AlignOptions {
  name: string;
  agentDir: string;
  // Optional per-check-in overrides. When absent the session runs on the
  // agent's OWN provider and model, read from its bob.yaml — the same pair
  // `bob run` uses (#155). `provider` names it the way bob.yaml does (a bob
  // provider, mapped to pi's id here); setting one replaces only that field.
  provider?: string;
  model?: string;
  // Test seam: the interactive session. Defaults to pi's InteractiveMode over
  // bob's session runtime.
  sessionRunner?: SessionRunner;
  // The host state root + positions root, for an ADOPTED agent: the setup
  // session runs the agent's grant-resolved config (capabilities, cwd). Its
  // POLICY is still the fixed read + write_soul (bob#204), never the grant's.
  hostRoot?: string;
  positionsRoot?: string;
  // The validated provider selection (loaded once by the CLI). Threaded to the
  // config resolution and the session factory; never re-loaded here.
  registry?: ProviderRegistry;
}

export interface AlignResult {
  exitCode: number;
  soulUpdated: boolean;
  // The canonical agent directory the session ran from (bob#204): the caller
  // reads anything else it needs (the flair block) from this same tree.
  agentDir: string;
  soulPath: string;
  soulHashBefore: string;
  soulHashAfter: string;
}

const META_PROMPT = (name: string, soulPath: string) =>
  `
You are ${name}. Time for a recurring alignment check — the founder is
reviewing how well your current persona still fits the role you do every day.

Your job in this session:
1. Read your current persona at ${soulPath}. This is who you are right now.
2. Surface what might be drifting:
   - Habits you've picked up that aren't in the persona
   - Things in the persona that aren't true anymore
   - New constraints, peers, channels, or rules that should be added
   - Pet peeves the founder has voiced lately
3. Ask short, specific questions. Don't fish — anchor on concrete signals.
4. When the human signals they're done ("ship it", "looks good", or similar),
   write the UPDATED full persona to ${soulPath} via the write_soul tool (its only
   argument is the content; its target is your own soul.md, bound by bob),
   OVERWRITING the previous version.
5. Summarize the deltas in one sentence after writing, then wait for exit.

Do NOT:
- Rewrite the persona from scratch when it just needs nudges.
- Treat alignment as re-onboarding. You already know who you are.
- Make up changes to feel productive. If nothing's drifted, say so and exit.

This is a 5-10 minute conversation, not a session. Keep it tight.
`.trim();

const FIRST_MESSAGE = (name: string, soulPath: string) =>
  `Hi ${name}. Quick alignment check — what feels off, what's drifted, what's new? Read your soul at ${soulPath} first.`;

export async function runAlign(opts: AlignOptions): Promise<AlignResult> {
  if (!AGENT_NAME.test(opts.name)) {
    throw new Error(`invalid agent name: ${JSON.stringify(opts.name)} (must match ${AGENT_NAME})`);
  }
  // bob#204: the agents root is canonicalized ONCE, before anything is read,
  // and that one tree supplies the session's config, its paths and the
  // write_soul binding. An --agent-dir naming a different agent's directory is
  // refused here, before the session starts - otherwise the check-in would run
  // as one agent and write another agent's soul.md.
  const { agentsRoot, agentDir, soulPath } = bindSetupSoulTarget({
    command: "bob align",
    name: opts.name,
    requestedAgentDir: opts.agentDir,
  });
  // bob#214: a --model override is resolved the way `bob run --model` resolves
  // it, so the session carries the declared limits of the model it runs (its
  // provider.models entry), not those of bob.yaml's provider.model.
  const { config: resolved } = resolveRunConfig({
    name: opts.name,
    agentsRoot,
    ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
    ...(opts.positionsRoot !== undefined ? { positionsRoot: opts.positionsRoot } : {}),
  });
  // resolveRunConfig has ALREADY mapped bob.yaml's provider to pi's id (run.ts
  // resolveProviderAndModel), so `resolved.provider` is used as-is; a caller's
  // provider is a bob name and is mapped here — once, at the boundary where a
  // bob name enters.
  const provider =
    opts.provider !== undefined
      ? mapBobProviderToPi(opts.provider, opts.registry)
      : resolved.provider;
  // bob.yaml declares context windows for its OWN provider only, so a
  // --provider naming another one leaves the session with no declared window:
  // the session factory refuses it, naming bob.yaml's provider.
  const { modelLimits, ...config } = resolved;
  if (!existsSync(soulPath)) {
    throw new Error(`cannot align ${opts.name}: ${soulPath} not found — run 'bob onboard' first`);
  }
  const soulHashBefore = hashFile(soulPath);

  const sessionConfig: RunSessionConfig = {
    ...config,
    // bob#204: the setup session's one write is the bob-owned `write_soul`, bound
    // to THIS agent's soul.md. pi's generic `write` is not granted.
    setupSoulPath: soulPath,
    // bob.yaml supplies both fields, the same pair `bob run` runs the agent on
    // (#155) — an alignment check-in that ran on some other model was aligning
    // an agent it was not looking at. An override replaces ONLY the field it
    // names: the model through resolveRunConfig above, the provider here.
    provider,
    providerRecord:
      opts.provider !== undefined
        ? providerRecord(opts.provider, opts.registry)
        : resolved.providerRecord,
    model: config.model,
    ...(modelLimits !== undefined && provider === resolved.provider ? { modelLimits } : {}),
    // The session's tools are the setup policy — read + write_soul for every
    // agent, adopted or not — never the role's or the grant's own set.
    tools: [...SETUP_TOOL_POLICY.tools],
    excludeTools: [...SETUP_TOOL_POLICY.excludeTools],
    appendSystemPrompt: META_PROMPT(opts.name, soulPath),
  };

  const runner = opts.sessionRunner ?? runInteractiveSession;
  // bob#625: an alignment is a setup process; it records start, stop and tools.
  const trail = new TrailRecorder({ agent: opts.name });
  sessionConfig.trail = trail;
  trail.start({ ver: readBuildInfo().version, pid: process.pid });
  let exitCode: number;
  try {
    exitCode = await runner({
      config: sessionConfig,
      policy: SETUP_TOOL_POLICY,
      initialMessage: FIRST_MESSAGE(opts.name, soulPath),
      ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
    });
  } catch (err) {
    trail.stop(1);
    trail.close();
    throw err;
  }
  trail.stop(exitCode);
  trail.close();

  const soulHashAfter = hashFile(soulPath);
  return {
    exitCode,
    soulUpdated: soulHashBefore !== soulHashAfter,
    agentDir,
    soulPath,
    soulHashBefore,
    soulHashAfter,
  };
}

function hashFile(path: string): string {
  if (!existsSync(path)) return "";
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
