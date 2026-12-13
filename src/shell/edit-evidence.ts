import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { gitEnvironment } from "./git-environment.js";
import { TOOL_EFFECTS } from "./tool-allowlist.js";
import { WRITE_SOUL_TOOL } from "./write-soul.js";

const COMMAND_RUNNER_TOOLS: ReadonlySet<string> = new Set(["run", "bash", "powershell"]);

/** True for command-runner tool names: run, bash, powershell. */
export function isCommandRunnerTool(toolName: string): boolean {
  return COMMAND_RUNNER_TOOLS.has(toolName);
}

/** True when the name is a write-class FILE-EDIT tool. `write_soul` is exempt
 *  by name: its writer row (bob#478) does not make it an edit tool. */
export function isFileEditTool(toolName: string): boolean {
  return (
    Object.hasOwn(TOOL_EFFECTS, toolName) &&
    TOOL_EFFECTS[toolName] === "writer" &&
    !COMMAND_RUNNER_TOOLS.has(toolName) &&
    toolName !== WRITE_SOUL_TOOL
  );
}

export function hasEditSuccessEvidence(toolName: string, result: unknown): boolean {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return false;
  const output = result as { details?: unknown; content?: unknown };
  if (!Array.isArray(output.content) || output.content.length === 0) return false;
  for (const block of output.content) {
    if (
      block === null ||
      typeof block !== "object" ||
      Array.isArray(block) ||
      block.type !== "text" ||
      typeof block.text !== "string" ||
      block.text.trim().length === 0
    )
      return false;
  }
  if (
    output.details !== undefined &&
    (output.details === null || typeof output.details !== "object" || Array.isArray(output.details))
  )
    return false;
  const details = output.details as Record<string, unknown> | undefined;
  // A refusal is not an edit, whatever else the result carries.
  if (details?.refused) return false;
  switch (toolName) {
    case "edit_lines":
    case "insert_after":
      return (
        typeof details?.fingerprint === "string" &&
        /^F#[0-9a-f]{16}$/.test(details.fingerprint) &&
        Number.isSafeInteger(details.lineDelta)
      );
    case "write_file":
      return (
        typeof details?.fingerprint === "string" &&
        /^F#[0-9a-f]{16}$/.test(details.fingerprint) &&
        typeof details.bytes === "number" &&
        Number.isSafeInteger(details.bytes) &&
        details.bytes >= 0
      );
    case "edit":
      return typeof details?.diff === "string" && details.diff.trim().length > 0;
    case "write":
    case "replace_lines": {
      const success =
        toolName === "write"
          ? /^Successfully wrote to [\s\S]+$/
          : /^Replaced lines [1-9]\d*-[1-9]\d* in [\s\S]+\.$/;
      return output.content.some((block) => success.test(block.text));
    }
    default:
      return false;
  }
}

interface RepositoryIdentity {
  workTree: string;
  gitDir: string;
}

export type RepositoryState =
  | ({
      kind: "git";
      tracked: Map<string, TrackedEntry>;
      tree: string;
      launchTrees: Set<string>;
      objectFormat: "sha1" | "sha256";
      historyCheckSkipped?: "limit" | "timeout" | "unavailable";
      historyBounded?: true;
    } & RepositoryIdentity)
  | { kind: "not a git work tree" | "unavailable" };

export interface RepositoryEditEvidence {
  cwd: string;
  before: RepositoryState;
  after: RepositoryState;
}

function git(
  cwd: string,
  args: string[],
  repository?: RepositoryIdentity,
  timeout = 5_000,
  maxBuffer = 16 * 1024 * 1024,
) {
  return spawnSync(
    "git",
    [
      "--no-replace-objects",
      "-c",
      "core.abbrev=no",
      "-c",
      "core.quotePath=false",
      "-c",
      "core.fsmonitor=false",
      ...(repository
        ? [`--git-dir=${repository.gitDir}`, `--work-tree=${repository.workTree}`]
        : []),
      ...args,
    ],
    {
      cwd,
      env: gitEnvironment(),
      encoding: "buffer",
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      maxBuffer,
    },
  );
}

function readGit(
  cwd: string,
  args: string[],
  repository?: RepositoryIdentity,
  timeoutMs?: number,
): Buffer {
  const result = git(cwd, args, repository, timeoutMs);
  if (result.error || result.status !== 0) throw new Error("git evidence unavailable");
  return result.stdout;
}

function gitLine(
  cwd: string,
  args: string[],
  repository?: RepositoryIdentity,
  timeoutMs?: number,
): string {
  const output = readGit(cwd, args, repository, timeoutMs).toString();
  if (!output.endsWith("\n")) throw new Error("incomplete git output");
  return output.slice(0, -1);
}

function resolveRepository(cwd: string, timeoutMs = 5_000): RepositoryIdentity {
  return {
    workTree: realpathSync(gitLine(cwd, ["rev-parse", "--show-toplevel"], undefined, timeoutMs)),
    gitDir: realpathSync(gitLine(cwd, ["rev-parse", "--absolute-git-dir"], undefined, timeoutMs)),
  };
}

function sameRepository(left: RepositoryIdentity, right: RepositoryIdentity): boolean {
  return left.workTree === right.workTree && left.gitDir === right.gitDir;
}

type TrackedEntry = { mode: string; object: string };

export const WHOLE_FILE_HASH_CAP_BYTES = 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
type StatKey = Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode">;
type ContentCache = Map<string, { stat: StatKey; entry: TrackedEntry }>;
const contentCaches = new WeakMap<RepositoryState, ContentCache>();

function sameStat(left: StatKey, right: StatKey): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.mode === right.mode
  );
}

function hashFile(fd: number, stat: BigIntStats, objectFormat: "sha1" | "sha256"): string {
  const hash = createHash(objectFormat).update(`blob ${stat.size}\0`);
  if (stat.size <= BigInt(WHOLE_FILE_HASH_CAP_BYTES)) {
    return hash.update(readFileSync(fd)).digest("hex");
  }
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let size = 0n;
  for (;;) {
    const read = readSync(fd, chunk, 0, chunk.length, null);
    if (read === 0) break;
    size += BigInt(read);
    if (size > stat.size) throw new Error("tracked file grew during hashing");
    hash.update(chunk.subarray(0, read));
  }
  if (size !== stat.size) throw new Error("tracked file shrank during hashing");
  return hash.digest("hex");
}

function trackedEntries(output: Buffer): Map<string, TrackedEntry> {
  const entries = new Map<string, TrackedEntry>();
  const records = output.toString("latin1").split("\0");
  if (records.pop() !== "") throw new Error("incomplete tracked listing");
  for (const record of records) {
    const tab = record.indexOf("\t");
    const fields = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    const [mode, object] = fields;
    if (
      tab < 0 ||
      fields.length !== 3 ||
      !/^(100644|100755|120000|160000)$/.test(mode) ||
      !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(object) ||
      fields[2] !== "0" ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw new Error("unsupported tracked entry");
    entries.set(path, { mode, object });
  }
  return entries;
}

function parentStat(path: Buffer): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return undefined;
    throw error;
  }
}

function trackedParents(
  absolute: Buffer,
  observed?: Map<string, { path: Buffer; stat: Stats | undefined }>,
) {
  const parents: { path: Buffer; stat: Stats | undefined }[] = [];
  for (let end = 1; end < absolute.length; end++) {
    if (end !== 1 && absolute[end] !== 0x2f) continue;
    const path = absolute.subarray(0, end);
    const key = path.toString("latin1");
    const observation = observed?.get(key) ?? { path, stat: parentStat(path) };
    observed?.set(key, observation);
    const { stat } = observation;
    parents.push(observation);
    if (!stat?.isDirectory()) return { parents, available: false };
  }
  return { parents, available: true };
}

function recheckParents(parents: ReturnType<typeof trackedParents>["parents"]): void {
  for (const { path, stat: before } of parents) {
    const after = parentStat(path);
    if (
      before?.dev !== after?.dev ||
      before?.ino !== after?.ino ||
      before?.isDirectory() !== after?.isDirectory()
    )
      throw new Error("tracked parent changed during observation");
  }
}

type WorkTreeObservation = {
  index?: Map<string, TrackedEntry>;
  entries: Map<string, TrackedEntry>;
};

function trackedContent(
  repository: RepositoryIdentity,
  objectFormat: "sha1" | "sha256",
  launch?: Map<string, TrackedEntry>,
  cache: ContentCache = new Map(),
  timeoutMs?: number,
  gitlinksFromIndex = false,
  observations?: WorkTreeObservation,
): Map<string, TrackedEntry> {
  const captureStartNs = BigInt(Date.now()) * 1_000_000n;
  const { workTree } = repository;
  const index =
    observations?.index ??
    trackedEntries(
      readGit(workTree, ["ls-files", "--stage", "-z", "--full-name"], repository, timeoutMs),
    );
  if (observations) observations.index = index;
  const content = new Map<string, TrackedEntry>();
  const observedParents = new Map<string, { path: Buffer; stat: Stats | undefined }>();
  const paths = [...new Set([...(launch?.keys() ?? []), ...index.keys()])].sort();
  for (const path of paths) {
    const observed = observations?.entries.get(path);
    if (observed) {
      content.set(path, observed);
      continue;
    }
    const gitlink = index.get(path) ?? launch?.get(path);
    if (gitlinksFromIndex && gitlink?.mode === "160000") {
      content.set(path, gitlink);
      observations?.entries.set(path, gitlink);
      continue;
    }
    const name = Buffer.from(path, "latin1");
    const absolute = Buffer.concat([Buffer.from(`${workTree}/`), name]);
    const baseline = launch?.get(path);
    let mode = "deleted";
    let bytes = Buffer.alloc(0);
    let object = "";
    let stat: BigIntStats | undefined;
    let fd: number | undefined;
    let { parents, available } = trackedParents(absolute, observedParents);
    try {
      if (available) {
        try {
          fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? "";
          if (code === "ELOOP") stat = lstatSync(absolute, { bigint: true });
          else if (!["ENOENT", "ENOTDIR"].includes(code)) throw error;
        }
      }
      if (fd !== undefined) {
        stat = fstatSync(fd, { bigint: true });
        const cached = cache.get(path);
        if (
          cached &&
          stat.mtimeNs < captureStartNs &&
          stat.ctimeNs < captureStartNs &&
          sameStat(stat, cached.stat)
        ) {
          content.set(path, cached.entry);
          observations?.entries.set(path, cached.entry);
          continue;
        }
      }
      cache.delete(path);
      if (available) {
        ({ parents, available } = trackedParents(absolute));
        if (!available) throw new Error("tracked parent changed before hashing");
      }
      if (stat?.isSymbolicLink()) {
        mode = "120000";
        bytes = readlinkSync(absolute, { encoding: "buffer" });
      } else if (fd !== undefined && stat?.isFile()) {
        mode = stat.mode & 0o111n ? "100755" : "100644";
        object = hashFile(fd, stat, objectFormat);
      } else if (stat?.isDirectory() && (index.get(path) ?? baseline)?.mode === "160000") {
        mode = "160000";
        const childPath = absolute.toString();
        if (!Buffer.from(childPath).equals(absolute)) throw new Error("unsupported submodule path");
        const child = resolveRepository(childPath, timeoutMs);
        object =
          child.workTree === realpathSync(childPath)
            ? gitLine(childPath, ["rev-parse", "--verify", "HEAD^{commit}"], child, timeoutMs)
            : ((index.get(path) ?? baseline)?.object ?? "");
        bytes = Buffer.from(object);
      } else if (stat) {
        throw new Error("unsupported tracked file type");
      }
      recheckParents(parents);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (mode === "120000") {
      object = createHash(objectFormat)
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
    }
    const entry = { mode, object };
    content.set(path, entry);
    observations?.entries.set(path, entry);
    if (
      (stat?.isFile() || stat?.isSymbolicLink()) &&
      stat.mtimeNs < captureStartNs &&
      stat.ctimeNs < captureStartNs
    )
      cache.set(path, { stat, entry });
    else cache.delete(path);
  }
  recheckParents([...observedParents.values()]);
  return content;
}

const LAUNCH_COMMIT_LIMIT = 10_000;
const LAUNCH_OBJECT_LIMIT = 10_000;

export interface RepositoryCaptureOptions {
  launchCommitLimit?: number;
  historyTimeoutMs?: number;
  gitTimeoutMs?: number;
}

/** True for a symbolic HEAD to an absent ref. */
function unbornHead(repository: RepositoryIdentity, timeoutMs?: number): boolean {
  const head = git(
    repository.workTree,
    ["symbolic-ref", "--quiet", "--no-recurse", "HEAD"],
    repository,
    timeoutMs,
  );
  if (head.error || head.status !== 0) return false;
  const output = head.stdout.toString();
  if (!/^refs\/[^\r\n]+\n$/.test(output)) return false;
  const target = output.slice(0, -1);
  const valid = git(repository.workTree, ["check-ref-format", target], repository, timeoutMs);
  if (valid.error || valid.status !== 0) return false;
  const result = git(repository.workTree, ["show-ref", "--exists", target], repository, timeoutMs);
  return !result.error && result.status === 2;
}

/**
 * A commit list longer than the limit is returned as historyBounded; a timeout or
 * failure is returned as historyCheckSkipped. Known work-root repositories retain the
 * distinct tree IDs from the first 10,000 commits `git rev-list --all` returns (the
 * default limit). An over-limit cwd history disables cwd repository evidence.
 * A work-root child whose enumeration failed is recorded as unknown.
 */
function launchTrees(
  repository: RepositoryIdentity,
  options: RepositoryCaptureOptions,
): {
  trees: Set<string>;
  historyCheckSkipped?: "limit" | "timeout" | "unavailable";
  historyBounded?: true;
} {
  const limit = options.launchCommitLimit ?? LAUNCH_COMMIT_LIMIT;
  const timeoutMs = options.historyTimeoutMs ?? options.gitTimeoutMs;
  const result = git(
    repository.workTree,
    ["rev-list", "--all", `--max-count=${limit + 1}`, "--format=%T", "--no-commit-header"],
    repository,
    timeoutMs,
  );
  if (result.error || result.status !== 0) {
    return {
      trees: new Set(),
      historyCheckSkipped:
        (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
          ? "timeout"
          : "unavailable",
    };
  }
  const output = result.stdout.toString();
  if (output === "") {
    // Unborn acceptance requires symbolic HEAD to an absent ref and no commit/tag objects.
    if (!unbornHead(repository, timeoutMs))
      return { trees: new Set(), historyCheckSkipped: "unavailable" };
    const refs = git(repository.workTree, ["show-ref"], repository, timeoutMs);
    if (refs.error || refs.status !== 1 || refs.stdout.length !== 0)
      return { trees: new Set(), historyCheckSkipped: "unavailable" };
    const objects = git(
      repository.workTree,
      ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype)"],
      repository,
      timeoutMs,
      (LAUNCH_OBJECT_LIMIT + 1) * "commit\n".length,
    );
    if (
      objects.error ||
      objects.status !== 0 ||
      /(?:^|\n)(?:error|fatal):/.test(objects.stderr.toString())
    ) {
      const code = (objects.error as NodeJS.ErrnoException | undefined)?.code;
      return {
        trees: new Set(),
        historyCheckSkipped:
          code === "ETIMEDOUT" ? "timeout" : code === "ENOBUFS" ? "limit" : "unavailable",
      };
    }
    const kinds = objects.stdout.toString();
    const entries = kinds === "" ? [] : kinds.endsWith("\n") ? kinds.slice(0, -1).split("\n") : [];
    if (entries.length > LAUNCH_OBJECT_LIMIT)
      return { trees: new Set(), historyCheckSkipped: "limit" };
    if (
      (kinds !== "" && !kinds.endsWith("\n")) ||
      entries.some((kind) => !/^(blob|tree)$/.test(kind))
    )
      return { trees: new Set(), historyCheckSkipped: "unavailable" };
    return { trees: new Set() };
  }
  const trees = output.endsWith("\n") ? output.slice(0, -1).split("\n") : [];
  if (!output.endsWith("\n") || trees.some((tree) => !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)))
    return { trees: new Set(), historyCheckSkipped: "unavailable" };
  if (trees.length > limit) return { trees: new Set(trees.slice(0, limit)), historyBounded: true };
  return { trees: new Set(trees) };
}

function contentTree(content: Map<string, TrackedEntry>, objectFormat: "sha1" | "sha256"): string {
  type Directory = Map<string, TrackedEntry | Directory>;
  const root: Directory = new Map();
  for (const [path, entry] of content) {
    if (entry.mode === "deleted") continue;
    const parts = path.split("/");
    const name = parts.pop();
    if (!name) throw new Error("invalid tracked path");
    let directory = root;
    for (const part of parts) {
      const child = directory.get(part) ?? new Map();
      if (!(child instanceof Map)) throw new Error("conflicting tracked paths");
      directory.set(part, child);
      directory = child;
    }
    if (directory.has(name)) throw new Error("conflicting tracked paths");
    directory.set(name, entry);
  }
  const hashDirectory = (directory: Directory): string => {
    const entries = [...directory].map(([name, entry]) => ({
      name: Buffer.from(name, "latin1"),
      sortName: Buffer.from(name + (entry instanceof Map ? "/" : ""), "latin1"),
      mode: entry instanceof Map ? "40000" : entry.mode,
      object: entry instanceof Map ? hashDirectory(entry) : entry.object,
    }));
    entries.sort((left, right) => Buffer.compare(left.sortName, right.sortName));
    const bytes = Buffer.concat(
      entries.map(({ name, mode, object }) =>
        Buffer.concat([
          Buffer.from(`${mode} `),
          name,
          Buffer.from([0]),
          Buffer.from(object, "hex"),
        ]),
      ),
    );
    return createHash(objectFormat).update(`tree ${bytes.length}\0`).update(bytes).digest("hex");
  };
  return hashDirectory(root);
}

function sameContent(left: Map<string, TrackedEntry>, right: Map<string, TrackedEntry>): boolean {
  for (const path of new Set([...left.keys(), ...right.keys()])) {
    const before = left.get(path);
    const after = right.get(path);
    if (
      (before?.mode ?? "deleted") !== (after?.mode ?? "deleted") ||
      (before?.object ?? "") !== (after?.object ?? "")
    )
      return false;
  }
  return true;
}

export function captureRepositoryState(
  cwd: string,
  launch?: RepositoryState,
  options: RepositoryCaptureOptions = {},
): RepositoryState {
  return captureRepository(cwd, launch, options);
}

function captureRepository(
  cwd: string,
  launch: RepositoryState | undefined,
  options: RepositoryCaptureOptions,
  workRoot = false,
  observations?: WorkTreeObservation,
): RepositoryState {
  if (
    options.launchCommitLimit !== undefined &&
    (!Number.isSafeInteger(options.launchCommitLimit) || options.launchCommitLimit <= 0)
  )
    return { kind: "unavailable" };
  if (launch && launch.kind !== "git") return { kind: "unavailable" };
  try {
    const timeoutMs = options.gitTimeoutMs;
    const inside = git(cwd, ["rev-parse", "--is-inside-work-tree"], undefined, timeoutMs);
    if (
      !inside.error &&
      ((inside.status === 0 && inside.stdout.toString().trim() === "false") ||
        (inside.status === 128 && inside.stderr.toString().includes("not a git repository")))
    ) {
      return { kind: "not a git work tree" };
    }
    if (inside.error || inside.status !== 0 || inside.stdout.toString().trim() !== "true") {
      return { kind: "unavailable" };
    }
    const repository = resolveRepository(cwd, options.gitTimeoutMs);
    if (launch?.kind === "git" && !workRoot && !sameRepository(launch, repository))
      return { kind: "unavailable" };
    const objectFormat =
      launch?.kind === "git"
        ? launch.objectFormat
        : gitLine(cwd, ["rev-parse", "--show-object-format"], repository, options.gitTimeoutMs);
    if (objectFormat !== "sha1" && objectFormat !== "sha256")
      throw new Error("unsupported object format");
    const history =
      launch?.kind === "git"
        ? {
            trees: launch.launchTrees,
            historyCheckSkipped: launch.historyCheckSkipped,
            historyBounded: launch.historyBounded,
          }
        : launchTrees(repository, options);
    // The repository-evidence path keeps treating an over-limit history as skipped.
    const historyBounded = workRoot && history.historyBounded === true;
    const historyTrees = workRoot || !history.historyBounded ? history.trees : new Set<string>();
    const historyCheckSkipped =
      !workRoot && history.historyBounded ? "limit" : history.historyCheckSkipped;
    const cache = (launch && contentCaches.get(launch)) ?? new Map();
    const tracked = trackedContent(
      repository,
      objectFormat,
      launch?.kind === "git" && !workRoot ? launch.tracked : undefined,
      cache,
      options.gitTimeoutMs,
      workRoot,
      observations,
    );
    const tree = contentTree(tracked, objectFormat);
    if (!sameRepository(repository, resolveRepository(cwd, options.gitTimeoutMs)))
      return { kind: "unavailable" };
    const state: RepositoryState = {
      kind: "git",
      ...repository,
      tracked,
      tree,
      launchTrees: historyTrees,
      objectFormat,
      ...(historyBounded ? { historyBounded: true } : {}),
      ...(historyCheckSkipped ? { historyCheckSkipped } : {}),
    };
    contentCaches.set(state, cache);
    return state;
  } catch {
    return { kind: "unavailable" };
  }
}

export function isVerifiedEdit(
  toolName: string,
  isError: unknown,
  result: unknown,
  repository?: RepositoryEditEvidence,
): boolean {
  if (isError === false && isFileEditTool(toolName) && hasEditSuccessEvidence(toolName, result)) {
    return true;
  }
  if (repository?.before.kind !== "git" || repository.after.kind !== "git") return false;
  const { cwd, before, after } = repository;
  if (before.historyCheckSkipped || after.historyCheckSkipped) return false;
  try {
    if (!sameRepository(before, after) || !sameRepository(before, resolveRepository(cwd)))
      return false;
    return !sameContent(before.tracked, after.tracked) && !before.launchTrees.has(after.tree);
  } catch {
    return false;
  }
}

// --- declared work root (bob#425) ------------------------------------------

export const WORK_ROOT_MAX_CHILD_DIRECTORIES = 200;
export const WORK_ROOT_CAPTURE_TIMEOUT_MS = 5_000;

export type WorkTreeLaunchState =
  | {
      kind: "known";
      head: string;
      tree: string;
      contentIdentity: string;
      launchTrees: Set<string>;
      gitDir: string;
      gitDirId: string;
      historyBounded?: true;
    }
  | { kind: "not a repo"; emptyAtLaunch: boolean }
  | { kind: "unborn" }
  | { kind: "unknown"; excludedByCap?: true };

export interface WorkRootLaunchSnapshot {
  root: string;
  launchedAtSeconds: number;
  trees: Map<string, WorkTreeLaunchState>;
  directoryNames: Map<string, string>;
}

export interface WorkRootCaptureOptions {
  gitTimeoutMs?: number;
  maxChildDirectories?: number;
  launchCommitLimit?: number;
}

export function workTreeCandidates(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function childDirectoryId(path: string): string | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

const workTreeStates = new WeakMap<WorkTreeLaunchState, RepositoryState>();

export function resolveWorkRoot(root: string): string | undefined {
  try {
    return realpathSync.native(root);
  } catch {
    return undefined;
  }
}

/** Canonicalize a repository's top level. Exported so tests can replace it. */
export function canonicalizeRepositoryWorkTree(path: string): string {
  return realpathSync.native(path);
}

export function repositoryWithinWorkRoot(
  canonicalRoot: string | undefined,
  repository: RepositoryState,
): boolean | undefined {
  if (canonicalRoot === undefined || repository.kind !== "git") return false;
  let workTree: string;
  try {
    workTree = canonicalizeRepositoryWorkTree(repository.workTree);
  } catch {
    return undefined;
  }
  const path = relative(canonicalRoot, workTree);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function contentIdentity(
  content: Map<string, TrackedEntry>,
  objectFormat: "sha1" | "sha256",
): string {
  return contentTree(
    new Map(
      [...content].map(([path, entry]) => [
        path,
        {
          ...entry,
          mode: entry.mode === "deleted" ? "deleted" : "100644",
        },
      ]),
    ),
    objectFormat,
  );
}

function captureWorkTree(
  path: string,
  timeoutMs: number,
  launch?: WorkTreeLaunchState,
  launchCommitLimit?: number,
): WorkTreeLaunchState {
  try {
    const before = launch && workTreeStates.get(launch);
    if (launch?.kind === "known" && !before) return { kind: "unknown" };
    const observations: WorkTreeObservation = { entries: new Map() };
    const state = captureRepository(
      path,
      before,
      {
        gitTimeoutMs: timeoutMs,
        ...(launchCommitLimit === undefined ? {} : { launchCommitLimit }),
      },
      true,
      observations,
    );
    if (state.kind === "not a git work tree")
      return { kind: "not a repo", emptyAtLaunch: readdirSync(path).length === 0 };
    if (
      state.kind !== "git" ||
      state.historyCheckSkipped ||
      state.workTree !== realpathSync.native(path)
    )
      return { kind: "unknown" };
    if (unbornHead(state, timeoutMs)) return { kind: "unborn" };
    const snapshotContent =
      before?.kind === "git"
        ? trackedContent(
            state,
            state.objectFormat,
            before.tracked,
            contentCaches.get(state),
            timeoutMs,
            true,
            observations,
          )
        : state.tracked;
    const stat = lstatSync(state.gitDir, { bigint: true });
    const captured: WorkTreeLaunchState = {
      kind: "known",
      gitDir: state.gitDir,
      gitDirId: `${stat.dev}:${stat.ino}`,
      head: gitLine(path, ["rev-parse", "--verify", "HEAD^{commit}"], state, timeoutMs),
      tree: state.tree,
      contentIdentity: contentIdentity(snapshotContent, state.objectFormat),
      launchTrees: state.launchTrees,
      ...(state.historyBounded ? { historyBounded: true } : {}),
    };
    workTreeStates.set(captured, state);
    return captured;
  } catch {
    return { kind: "unknown" };
  }
}

function commitChangedContent(
  cwd: string,
  commit: string,
  remainingMs: () => number,
  replacedCommit?: string,
): boolean {
  const headers = readGit(cwd, ["cat-file", "commit", commit], undefined, remainingMs())
    .toString()
    .split("\n\n", 1)[0]
    .split("\n");
  const parent = replacedCommit ?? headers.find((line) => line.startsWith("parent "))?.slice(7);
  if (parent === undefined) {
    return readGit(cwd, ["ls-tree", commit], undefined, remainingMs()).length > 0;
  }
  return (
    gitLine(cwd, ["rev-parse", `${commit}^{tree}`], undefined, remainingMs()) !==
    gitLine(cwd, ["rev-parse", `${parent}^{tree}`], undefined, remainingMs())
  );
}

function parseReflogSelector(
  selector: string,
): { ref: string; timestamp: string; zone: string } | undefined {
  const selected = selector.match(/^(.*)@\{(-?\d+) ([+-]\d{4})\}$/s);
  return selected ? { ref: selected[1], timestamp: selected[2], zone: selected[3] } : undefined;
}

export function replacedCommitFromReflog(
  raw: string,
  selector: string,
  commit: string,
  action: string,
): string | undefined {
  const selected = parseReflogSelector(selector);
  if (!selected) return undefined;
  const records = raw
    .split("\n")
    .map((line) => {
      // Git strips < and > from the name and email, so the ident ends at its closing >.
      const header = line.match(
        /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([^<>]*<[^<>]*>) (-?\d+) ([+-]\d{4})\t/,
      );
      if (!header || line.slice(header[0].length) !== action) return null;
      return header;
    })
    .filter(
      (record) =>
        record !== null &&
        record[2] === commit &&
        record[4] === selected.timestamp &&
        record[5] === selected.zone,
    );
  // Two matching same-second amends, second a no-op of the first, deny the first amend's credit (fail-closed by design).
  return records.length === 1 ? records[0]?.[1] : undefined;
}

function amendChangedContent(
  cwd: string,
  commit: string,
  selector: string,
  action: string,
  remainingMs: () => number,
): boolean {
  const selected = parseReflogSelector(selector);
  if (!selected) return false;
  const ref = selected.ref;
  const sharedHead = ref === "main-worktree/HEAD" || /^worktrees\/[^/]+\/HEAD$/.test(ref);
  const logPath = sharedHead
    ? join(
        gitLine(
          cwd,
          ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          undefined,
          remainingMs(),
        ),
        ...(ref === "main-worktree/HEAD"
          ? ["logs", "HEAD"]
          : ["worktrees", ref.split("/")[1], "logs", "HEAD"]),
      )
    : gitLine(
        cwd,
        ["rev-parse", "--path-format=absolute", "--git-path", `logs/${ref}`],
        undefined,
        remainingMs(),
      );
  // Use the old id in the amend's own record; deny credit if it cannot be read.
  const replacedCommit = replacedCommitFromReflog(
    readFileSync(logPath, "utf8"),
    selector,
    commit,
    action,
  );
  return (
    replacedCommit !== undefined && commitChangedContent(cwd, commit, remainingMs, replacedCommit)
  );
}

// Heuristic: %gs is a reflog subject label; update-ref -m or a crafted log can set it.
function hasCommitLabelWithContentChange(
  cwd: string,
  timeoutMs: number,
  launchedAtSeconds: number,
): boolean {
  const deadline = performance.now() + timeoutMs;
  const remainingMs = () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("reflog scan deadline exceeded");
    return Math.ceil(remaining);
  };
  try {
    const reflog = readGit(
      cwd,
      ["reflog", "show", "--all", "--date=raw", "--format=%H%x00%gD%x00%gs"],
      undefined,
      remainingMs(),
    ).toString();
    for (const entry of reflog.split("\n")) {
      if (performance.now() >= deadline) return false;
      try {
        const [commit, selector, action] = entry.split("\0");
        const timestamp = parseReflogSelector(selector ?? "")?.timestamp;
        if (
          timestamp !== undefined &&
          Number(timestamp) >= launchedAtSeconds &&
          ((/^commit(?: \(initial\))?:/.test(action ?? "") &&
            commitChangedContent(cwd, commit, remainingMs)) ||
            (action?.startsWith("commit (amend):") &&
              amendChangedContent(cwd, commit, selector, action, remainingMs)))
        )
          return performance.now() < deadline;
      } catch {}
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Capture immediate child directories, excluding symlinks, in name order up to
 * maxChildDirectories; directories beyond the capture bound are marked unknown.
 */
export function captureWorkRootSnapshot(
  root: string,
  options: WorkRootCaptureOptions = {},
): WorkRootLaunchSnapshot | undefined {
  const maxChildren = options.maxChildDirectories ?? WORK_ROOT_MAX_CHILD_DIRECTORIES;
  const timeoutMs = options.gitTimeoutMs ?? WORK_ROOT_CAPTURE_TIMEOUT_MS;
  const launchedAtSeconds = Math.floor(Date.now() / 1000);
  let names: string[];
  try {
    names = workTreeCandidates(root);
  } catch {
    return undefined;
  }
  const trees = new Map<string, WorkTreeLaunchState>();
  const directoryNames = new Map<string, string>();
  for (const [index, name] of names.entries()) {
    const directoryId = childDirectoryId(join(root, name));
    if (directoryId === undefined) return undefined;
    directoryNames.set(directoryId, name);
    trees.set(
      name,
      index >= maxChildren
        ? { kind: "unknown", excludedByCap: true }
        : captureWorkTree(join(root, name), timeoutMs, undefined, options.launchCommitLimit),
    );
  }
  return { root, launchedAtSeconds, trees, directoryNames };
}

/**
 * Existing trees need changed working content across snapshot and current index
 * paths, using gitlink IDs for submodules and excluding file modes,
 * a full tree absent from the retained launch-history window, the same repository
 * and a launch HEAD ancestor. New or initially empty non-repository children need
 * a reflog commit entry at or after the launch second with a changed commit tree
 * or a nonempty root tree (a heuristic).
 * A child that existed at launch, under any later name, retains its launch state.
 * Unborn, non-empty non-repository and unknown states never count. New and launch
 * children are checked in name order within their own class, new children first.
 * New children get half of maxChildDirectories, rounded up; launch children get
 * the other half;
 * slots a class does not need are passed to the other class. Qualifying trees may
 * be unrelated to the task. Reflog labels and local times can be forged.
 * Known work-root repositories retain the distinct tree IDs from the first 10,000
 * commits `git rev-list --all` returns (the default limit). An over-limit cwd
 * history disables cwd repository evidence.
 * A child whose launch-history enumeration times out or fails is recorded as unknown.
 * A tracked-content change can verify when the repository identity and ancestry checks
 * pass and the resulting full tree is absent from that window. This
 * can include recreating a tree found only beyond the window. An initially untracked
 * file that is present in the ending index and on disk can count as changed even when
 * its bytes have not changed. Failed edit gates report cap exclusions in a best-effort
 * outcome record when the run log is available.
 */
export function isWorkRootEditVerified(
  snapshot: WorkRootLaunchSnapshot,
  options: WorkRootCaptureOptions = {},
): boolean {
  return checkWorkRootEditEvidence(snapshot, options).verified;
}

export interface WorkRootEditEvidence {
  verified: boolean;
  notExamined: number;
}

function workRootExaminedPerClass(
  newChildren: number,
  launchChildren: number,
  maxChildren: number,
): { newChildren: number; launchChildren: number } {
  const newShare = Math.ceil(maxChildren / 2);
  const launchShare = maxChildren - newShare;
  return {
    newChildren: Math.min(newChildren, newShare + Math.max(0, launchShare - launchChildren)),
    launchChildren: Math.min(launchChildren, launchShare + Math.max(0, newShare - newChildren)),
  };
}

export function checkWorkRootEditEvidence(
  snapshot: WorkRootLaunchSnapshot,
  options: WorkRootCaptureOptions = {},
): WorkRootEditEvidence {
  const maxChildren = options.maxChildDirectories ?? WORK_ROOT_MAX_CHILD_DIRECTORIES;
  const timeoutMs = options.gitTimeoutMs ?? WORK_ROOT_CAPTURE_TIMEOUT_MS;
  const result: WorkRootEditEvidence = { verified: false, notExamined: 0 };
  let names: string[];
  try {
    names = workTreeCandidates(snapshot.root);
  } catch {
    return result;
  }
  const launchChildren: { name: string; launch: WorkTreeLaunchState }[] = [];
  const newChildren: { name: string; launch?: undefined }[] = [];
  for (const name of names) {
    const directoryId = childDirectoryId(join(snapshot.root, name));
    if (directoryId === undefined) continue;
    const launchName = snapshot.directoryNames.get(directoryId);
    const launch = launchName === undefined ? undefined : snapshot.trees.get(launchName);
    if (launch) launchChildren.push({ name, launch });
    else newChildren.push({ name });
  }
  const examined = workRootExaminedPerClass(newChildren.length, launchChildren.length, maxChildren);
  const candidates = [
    ...newChildren.slice(0, examined.newChildren),
    ...launchChildren.slice(0, examined.launchChildren),
  ];
  result.notExamined =
    launchChildren.length +
    newChildren.length -
    candidates.length +
    candidates.filter(({ launch }) => launch?.kind === "unknown" && launch.excludedByCap).length;
  for (const { name, launch } of candidates) {
    if (launch?.kind === "unknown" || launch?.kind === "unborn") continue;
    const path = join(snapshot.root, name);
    const end = captureWorkTree(
      path,
      timeoutMs,
      launch?.kind === "known" ? launch : undefined,
      options.launchCommitLimit,
    );
    if (end.kind !== "known") continue;
    if (launch?.kind === "known") {
      if (end.gitDirId !== launch.gitDirId) continue;
      const ancestor = git(
        path,
        ["merge-base", "--is-ancestor", launch.head, end.head],
        undefined,
        timeoutMs,
      );
      if (ancestor.error || ancestor.status !== 0) continue;
      if (end.contentIdentity !== launch.contentIdentity && !launch.launchTrees.has(end.tree))
        return { ...result, verified: true };
      continue;
    }
    if (launch && !launch.emptyAtLaunch) continue;
    if (hasCommitLabelWithContentChange(path, timeoutMs, snapshot.launchedAtSeconds))
      return { ...result, verified: true };
  }
  return result;
}
