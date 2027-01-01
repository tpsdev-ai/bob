import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { trimBlanks } from "./bob-yaml.js";
import { invalidFinalMarkerNote, parseFinalMarkers } from "./compaction-contract.js";
import { ExplorationBudgetError, parseExplorationBudget } from "./exploration-budget.js";
import type { BobRole } from "./index.js";
import { ModelBudgetError, parseSessionBudget, type SessionBudget } from "./session-budget.js";

export interface RoleTemplate {
  role: BobRole;
  soul: string; // markdown persona file contents
  // The role's tool policy — the CEILING an agent's bob.yaml can narrow but
  // never widen (tool-allowlist.ts). `allowResidentShell` moves the residency
  // opt-in here, out of bob.yaml: whether an unattended agent keeps a shell is
  // a property of the ROLE, not of a file the agent itself can edit.
  tools: {
    allow: string[];
    allowResidentShell?: boolean;
    // bob#244: removes the resident egress exclusion for the web tools (an
    // explicit tools.exclude entry still wins). The shell grant above does not
    // cover them.
    allowResidentWeb?: boolean;
  };
  // bob#600: true when flair_write saves a memory privately unless the call
  // shares it, and the memory tools show the agent's own memories by the turn
  // that asks (bob#609). bob.yaml's `flair.private_memories` may turn it on for one agent,
  // never off against the role (capability-loader.ts). Validated at load.
  privateMemories?: boolean;
  default_provider?: string;
  default_model?: string;
  exploration_budget?: number;
  // Completion gate for bob run and launch with a prompt; mail turns are exempt.
  require_edit_or_blocked?: boolean;
  // bob#365: the markers a final report begins with (e.g. ["DONE", "BLOCKED"]).
  // Declared, a one-shot run's turn with text and no tool call whose trimmed
  // text does not start with one is narration, not a final report: bob
  // re-prompts it, bounded; final text read from session state with no observed
  // assistant ending is never a final report. Absent: the plain final-message
  // rule. Mail turns are exempt from this narration re-prompt. Validated at
  // load: a non-empty list of non-empty strings without surrounding whitespace
  // (runAgent checks the resolved list again before the session starts).
  final_markers?: string[];
  // bob#214: the role's session budget — when to compact (a fraction of the
  // model's context window, checked between model calls) and how much to think
  // (off | low | high). bob.yaml's `session:` block overrides either key for
  // one agent. Absent: pi's own defaults. Validated at load: an unknown key or
  // a malformed value is a load error, like any other role.json defect.
  session?: SessionBudget;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

// Roles ship at <repo>/roles/<role>/ in a checkout AND at
// node_modules/@tpsdev-ai/bob/roles/<role>/ after npm install (the
// `files: ["dist", "bin", "roles"]` in package.json puts them in the
// published tarball). This module sits two levels below the package
// root in BOTH shapes — src/shell/role-loader.ts in a checkout,
// dist/shell/role-loader.js once built — so one path covers both.
const CANDIDATE_PATHS = [join(__dirname, "..", "..", "roles")];

// Role names must be lowercase alphanumerics + hyphens. Defense against
// caller-controlled path traversal: a role like "../../../etc" would
// escape CANDIDATE_PATHS via join(); the regex blocks any such input
// before it reaches the filesystem.
const ROLE_NAME = /^[a-z0-9-]+$/;

export function loadRole(role: BobRole): RoleTemplate {
  return loadRoleFrom(CANDIDATE_PATHS, role);
}

/**
 * loadRole over the given roles directories, searched in order. loadRole is
 * this over bob's shipped roles directory, the only roots any launch path
 * uses. Tests pass a temporary directory so a fixture role.json goes through
 * the same parse and validation. Not re-exported from the package index.
 */
export function loadRoleFrom(roots: readonly string[], role: BobRole): RoleTemplate {
  if (!ROLE_NAME.test(role)) {
    throw new Error(`invalid role name: ${role} (must match ${ROLE_NAME})`);
  }
  for (const base of roots) {
    const dir = join(base, role);
    if (!existsSync(dir)) continue;
    const soulPath = join(dir, "soul.md");
    const configPath = join(dir, "role.json");
    if (!existsSync(soulPath) || !existsSync(configPath)) continue;
    const soul = readFileSync(soulPath, "utf8");
    const raw = readFileSync(configPath, "utf8");
    let config: Omit<RoleTemplate, "soul" | "role"> & { session?: unknown };
    try {
      config = JSON.parse(raw);
    } catch {
      // The parser's message can quote the file, so it is left out.
      throw new Error(`${configPath} is not valid JSON. The file ships with bob: reinstall bob.`);
    }
    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      throw new Error(
        `${configPath} must be a JSON object. The file ships with bob: reinstall bob.`,
      );
    }
    const allow: unknown = (config.tools as { allow?: unknown } | null | undefined)?.allow;
    if (!Array.isArray(allow) || !allow.every((name) => typeof name === "string")) {
      throw new Error(
        `${configPath}: "tools.allow" must be a list of tool names. The file ships with bob: reinstall bob.`,
      );
    }
    let session: SessionBudget | undefined;
    if (config.session !== undefined) {
      if (
        config.session === null ||
        typeof config.session !== "object" ||
        Array.isArray(config.session)
      ) {
        throw new ModelBudgetError(`${configPath}: "session" must be an object.`);
      }
      session = parseSessionBudget(
        config.session as Record<string, unknown>,
        `${configPath} "session"`,
      );
    }
    let explorationBudget: number | undefined;
    if (config.exploration_budget !== undefined) {
      explorationBudget = parseExplorationBudget(config.exploration_budget);
      if (explorationBudget === undefined) {
        throw new ExplorationBudgetError(
          `${configPath}: "exploration_budget" must be a positive whole number.`,
        );
      }
    }
    let requireEditOrBlocked: boolean | undefined;
    if (config.require_edit_or_blocked !== undefined) {
      if (typeof config.require_edit_or_blocked !== "boolean") {
        throw new Error(`${configPath}: "require_edit_or_blocked" must be true or false.`);
      }
      requireEditOrBlocked = config.require_edit_or_blocked;
    }
    if (config.privateMemories !== undefined && typeof config.privateMemories !== "boolean") {
      throw new Error(`${configPath}: "privateMemories" must be true or false.`);
    }
    let finalMarkers: string[] | undefined;
    if (config.final_markers !== undefined) {
      finalMarkers = parseFinalMarkers(config.final_markers);
      if (finalMarkers === undefined) {
        throw new Error(
          `${configPath}: "final_markers" must be a non-empty list of non-empty strings without leading or trailing whitespace, commas or line breaks.${invalidFinalMarkerNote(config.final_markers)}`,
        );
      }
    }
    return {
      ...config,
      role,
      soul,
      tools: { ...config.tools, allow: allow.map(trimBlanks) },
      ...(session !== undefined ? { session } : {}),
      ...(explorationBudget !== undefined ? { exploration_budget: explorationBudget } : {}),
      ...(requireEditOrBlocked !== undefined
        ? { require_edit_or_blocked: requireEditOrBlocked }
        : {}),
      ...(finalMarkers !== undefined ? { final_markers: finalMarkers } : {}),
    } as RoleTemplate;
  }
  throw new Error(`unknown role: ${role}. Looked in: ${roots.join(", ")}`);
}
