// `bob onboard` interactive flow.
//
// The Office Space "restructuring consultants" pattern: start pi's interactive
// TUI with a meta-system-prompt that frames the session as a hiring interview.
// The agent interviews the human about the role, then writes its own persona to
// soul.md. When the human exits the session, bob reads back soul.md and reports
// whether it was updated.
//
// The session comes from bob's ONE factory through pi's InteractiveMode
// (session.ts) — bob never spawns the pi CLI, and no argument reaches the
// session. The interview runs under the FIXED setup policy
// (read + write_soul, session.ts SETUP_TOOL_POLICY), which may exceed the role's
// ceiling: onboarding and alignment are privileged local setup commands
// available to whoever runs bob as that OS user (see README "Stated
// exceptions"). `write_soul` is bob's own tool (write-soul.ts): it takes content
// only, and its one target is the soul.md of the agent the session runs as
// (bob#204).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readBuildInfo } from "./build-info.js";
import { type ProviderRegistry, providerRecord } from "./provider-registry.js";
import { mapBobProviderToPi, type RunSessionConfig, resolveRunConfig } from "./run.js";
import { runInteractiveSession, SETUP_TOOL_POLICY, type SessionDeps } from "./session.js";
import type { ToolPolicy } from "./tool-allowlist.js";
import { TrailRecorder } from "./trail/record.js";
import { bindSetupSoulTarget } from "./write-soul.js";

export interface OnboardOptions {
  // Agent identity (must already exist on disk via initAgent).
  name: string;
  role: string;
  agentDir: string;
  // Provider + model for the interview. bob.yaml is stamped from these at init
  // time; when given here they override the file for this session only (the
  // same per-call semantics as `bob run --model`).
  provider: string;
  model: string;
  // Test seam: run the interactive session. Defaults to pi's InteractiveMode
  // over bob's session runtime.
  sessionRunner?: SessionRunner;
  deps?: SessionDeps;
  // The validated provider selection (loaded once by the CLI). Threaded to the
  // config resolution and the session factory; never re-loaded here.
  registry?: ProviderRegistry;
  // The host state root + positions root, for an ADOPTED agent: the setup
  // session runs the agent's grant-resolved config (capabilities, cwd). Its
  // POLICY is still the fixed read + write_soul (bob#204), never the grant's.
  // Defaults match resolveRunConfig.
  hostRoot?: string;
  positionsRoot?: string;
}

// The interactive-session seam. Defaults to pi's InteractiveMode; tests inject
// one that drives a fake session (no TTY, no model).
export type SessionRunner = (input: {
  config: RunSessionConfig;
  policy: ToolPolicy;
  initialMessage: string;
  deps?: SessionDeps;
  registry?: ProviderRegistry;
}) => Promise<number>;

export interface OnboardResult {
  exitCode: number;
  soulUpdated: boolean;
  soulPath: string;
  soulHashBefore: string;
  soulHashAfter: string;
}

// Mirror of init.ts AGENT_NAME — agent names are filesystem paths AND get
// embedded in system prompts, so the regex doubles as path-traversal +
// prompt-injection defense (no `..`, no `/`, no newlines).
const AGENT_NAME = /^[a-z0-9-]+$/;
const ROLE_NAME = /^[a-z0-9-]+$/;

const META_PROMPT = (name: string, role: string, soulPath: string) =>
  `
You are being onboarded as a new agent named "${name}" into the "${role}" role at TPS / LifestyleLab.
This session is a hiring interview — the human in front of you is shaping your persona through conversation.

Your job in this session:
1. Read the seed persona at ${soulPath}. Treat it as a starting point, not a final answer.
2. Interview the human. Open with the Bob question — "What would you say... you'd want me to do here?" — and follow up with whatever you need to do the job well:
   - What's the founder's working style? Tone? What gets surfaced, what gets filtered?
   - What does "good" look like in this role? What does "bad" look like?
   - What channels do you operate in? Who are your peers?
   - What hard rules exist? What's off-limits?
   - What's the founder's pet peeve about people in this role?
3. As you learn, refine the persona DRAFT in your head. Don't write to disk yet.
4. When the human signals they're done ("ship it", "that's enough", "we're good", or similar),
   write the FULL refined persona to ${soulPath} using the write_soul tool (its only argument
   is the content; its target is your own soul.md, bound by bob), OVERWRITING whatever is there.
   The persona should be markdown, first-person, written in YOUR voice as ${name}.
5. After writing, summarize in one sentence what you wrote, then wait for the human to exit.

Do NOT:
- Treat this as a coding task — it's a conversation.
- Write to soul.md prematurely or repeatedly.
- Make up facts about the team or environment. Ask.
- Be servile. You're being hired as a peer, not a butler.

The conversation should feel like a real interview — short turns, real curiosity,
and ending with a persona that's recognizably ${name}, not a template.
`.trim();

const FIRST_MESSAGE = (name: string, role: string, soulPath: string) =>
  `Hello ${name}. We're going to shape your persona for the ${role} role. Start by reading your seed soul at ${soulPath}, then interview me. When you have what you need, write the refined persona back.`;

export async function runOnboard(opts: OnboardOptions): Promise<OnboardResult> {
  if (!AGENT_NAME.test(opts.name)) {
    throw new Error(`invalid agent name: ${JSON.stringify(opts.name)} (must match ${AGENT_NAME})`);
  }
  if (!ROLE_NAME.test(opts.role)) {
    throw new Error(`invalid role: ${JSON.stringify(opts.role)} (must match ${ROLE_NAME})`);
  }
  // The interview session runs the agent's OWN config (bob.yaml capabilities,
  // cwd, credentials) with the interview meta-prompt appended, and the fixed
  // setup policy (read + write_soul) — never the role's or the grant's own tools,
  // for an ordinary agent and an ADOPTED one alike (bob#204). An adopted agent's
  // config is still resolved from its grant (capabilities, cwd).
  //
  // bob#204: the agents root is canonicalized ONCE, before anything is read,
  // and that one tree supplies the config, the session's paths and the
  // write_soul binding. An agent directory that is not `<root>/<name>` is
  // refused before the session starts.
  const { agentsRoot, soulPath } = bindSetupSoulTarget({
    command: "bob onboard",
    name: opts.name,
    requestedAgentDir: opts.agentDir,
  });
  const { config } = resolveRunConfig({
    name: opts.name,
    agentsRoot,
    ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
    ...(opts.hostRoot !== undefined ? { hostRoot: opts.hostRoot } : {}),
    ...(opts.positionsRoot !== undefined ? { positionsRoot: opts.positionsRoot } : {}),
  });
  const soulHashBefore = hashFile(soulPath);
  const sessionConfig: RunSessionConfig = {
    ...config,
    provider: mapBobProviderToPi(opts.provider, opts.registry),
    providerRecord: providerRecord(opts.provider, opts.registry),
    model: opts.model,
    // bob#204: the setup session's one write is the bob-owned `write_soul`, bound
    // to THIS agent's soul.md. pi's generic `write` is not granted.
    setupSoulPath: soulPath,
    // The session's tools are the setup policy — read + write_soul for every
    // agent, adopted or not — never the role's or the grant's own set.
    tools: [...SETUP_TOOL_POLICY.tools],
    excludeTools: [...SETUP_TOOL_POLICY.excludeTools],
    appendSystemPrompt: META_PROMPT(opts.name, opts.role, soulPath),
  };

  const runner = opts.sessionRunner ?? runInteractiveSession;
  // bob#625: a setup session is a process of its own; it records start, stop and
  // every tool call.
  const trail = new TrailRecorder({ agent: opts.name });
  sessionConfig.trail = trail;
  trail.start({ ver: readBuildInfo().version, pid: process.pid });
  let exitCode: number;
  try {
    exitCode = await runner({
      config: sessionConfig,
      policy: SETUP_TOOL_POLICY,
      initialMessage: FIRST_MESSAGE(opts.name, opts.role, soulPath),
      deps: opts.deps,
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
    soulPath,
    soulHashBefore,
    soulHashAfter,
  };
}

function hashFile(path: string): string {
  if (!existsSync(path)) return "";
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
