// bob#478: the composition rules for an agent with a private set point.
//
// 1. A Google-granted agent (an agent with a Google policy) may create no
//    session holding a TOOL_EFFECTS writer, an unclassified name, or web
//    (holdsWeb), and its policy may not set allowResidentShell or
//    allowResidentWeb. `write_soul` is exempt by name in setup sessions only.
//    Unclassified names are dropped from the policy at configuration; a session
//    holding one afterwards is refused.
// 2. A private session's tools are an explicit per-set-point allow-list and
//    never a tool that writes model-authored text to a store an untagged session
//    can read.

import type { CompositionView } from "./data-class.js";
import { holdsWeb } from "./data-class.js";
import type { PrivateReason } from "./provenance-guard.js";
import type { ToolPolicy } from "./tool-allowlist.js";
import { TOOL_EFFECTS, type ToolEffect } from "./tool-allowlist.js";
import { WRITE_SOUL_TOOL } from "./write-soul.js";

export type CompositionStage = "configuration" | "creation" | "bind" | "reload";

type Effects = Readonly<Record<string, ToolEffect>>;

/** The policy a Google-granted agent's session runs with: unclassified names dropped. */
export function dropUnclassifiedTools(
  policy: ToolPolicy,
  effects: Effects = TOOL_EFFECTS,
): ToolPolicy {
  const unclassified = policy.tools.filter((name) => !Object.hasOwn(effects, name));
  if (unclassified.length === 0) return policy;
  return { ...policy, excludeTools: [...new Set([...policy.excludeTools, ...unclassified])] };
}

/** Every way a Google-granted agent's session view breaks rule 1. */
export function grantedCompositionProblems(
  view: Pick<CompositionView, "extensions" | "tools">,
  opts: {
    setup: boolean;
    policy?: Pick<ToolPolicy, "allowResidentShell" | "allowResidentWeb">;
    effects?: Effects;
  },
): string[] {
  const effects = opts.effects ?? TOOL_EFFECTS;
  const problems: string[] = [];
  if (opts.policy?.allowResidentShell === true)
    problems.push("allowResidentShell is true (set tools.allowResidentShell: false in bob.yaml)");
  if (opts.policy?.allowResidentWeb === true)
    problems.push("allowResidentWeb is true (set tools.allowResidentWeb: false in bob.yaml)");
  for (const { name } of view.tools) {
    if (!Object.hasOwn(effects, name)) {
      problems.push(`${name} is unclassified`);
    } else if (effects[name] === "writer" && !(opts.setup && name === WRITE_SOUL_TOOL)) {
      problems.push(`${name} is a writer`);
    }
  }
  if (holdsWeb(view)) problems.push("the session holds web");
  return problems;
}

export function assertGrantedComposition(stage: CompositionStage, problems: string[]): void {
  if (problems.length === 0) return;
  throw new Error(
    `bob: refusing a Google-granted agent's session at ${stage}: ${problems.join("; ")}. A Google-granted agent's sessions hold no writer (setup's ${WRITE_SOUL_TOOL} excepted), unclassified name or web.`,
  );
}

/** Each private set point's explicit tool allow-list. */
export const PRIVATE_SESSION_TOOLS: Readonly<Record<PrivateReason, readonly string[]>> =
  Object.freeze({
    "google-read": Object.freeze(["calendar_events", "calendar_event", "mail_search", "mail_read"]),
    "broker-result": Object.freeze([]),
    "interpreter-input": Object.freeze([]),
    "voice-transcript": Object.freeze(["reachy_say"]),
  });

// Tools that write model-authored text to a store an untagged session can read:
// memory, mail, a Discord channel, the office status, and every file writer.
const STORE_WRITING_TOOLS: ReadonlySet<string> = new Set([
  "flair_write",
  "mail_send",
  "discord_reply",
  "observatory_report",
]);

/**
 * Every way a private session's tool names break rule 2. A session private for
 * several reasons holds only tools on the allow-list of each one.
 */
export function privateSessionToolProblems(
  reasons: PrivateReason | readonly PrivateReason[],
  tools: readonly string[],
  effects: Effects = TOOL_EFFECTS,
): string[] {
  const each: readonly PrivateReason[] = typeof reasons === "string" ? [reasons] : reasons;
  const problems: string[] = [];
  for (const name of tools) {
    if (STORE_WRITING_TOOLS.has(name) || effects[name] === "writer") {
      problems.push(`${name} writes to a store an untagged session can read`);
      continue;
    }
    for (const reason of each) {
      if (!PRIVATE_SESSION_TOOLS[reason].includes(name)) {
        problems.push(`${name} is not on the ${reason} session's tool allow-list`);
      }
    }
  }
  return problems;
}

export function assertPrivateSessionTools(
  reasons: PrivateReason | readonly PrivateReason[],
  tools: readonly string[],
): void {
  const problems = privateSessionToolProblems(reasons, tools);
  if (problems.length === 0) return;
  const named = typeof reasons === "string" ? reasons : reasons.join(", ");
  throw new Error(`bob: refusing a private (${named}) session: ${problems.join("; ")}.`);
}
