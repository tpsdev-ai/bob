import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readBobYamlText, readProviderLimits } from "./bob-yaml.js";
import { piOpenAiCompletionsModel } from "./init.js";
import {
  DEFAULT_PROVIDER_REGISTRY,
  type ProviderRegistry,
  providerApiForRuntime,
  reservedProviderNames,
  resolveRuntimeProviderName,
} from "./provider-registry.js";
import { resolveRunConfig } from "./run.js";
import { assertNoReservedProviderEntries } from "./session.js";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function applyModelScaffold(
  name: string,
  agentsRoot = join(homedir(), "agents"),
  registry?: ProviderRegistry,
): string {
  const { agentDir, provider, model, config, voiceProvider } = resolveRunConfig({
    name,
    agentsRoot,
    ...(registry !== undefined ? { registry } : {}),
  });
  const limits = readProviderLimits(readBobYamlText(join(agentDir, "bob.yaml")), registry);
  // bob#579 slice 3: every target with a base_url — the primary and any
  // fallback entry that names one — is written by ONE pass and ONE write. An
  // agent whose primary has no base_url but whose fallback has one is allowed.
  const targets: Array<{
    provider: string;
    model: string;
    baseUrl: string;
    contextWindow?: number;
    // bob#356: change only the list of models of a provider that models.json has already.
    beside?: true;
  }> = [];
  if (limits.baseUrl !== undefined) {
    if (config.modelLimits === undefined) {
      throw new Error("bob models: provider.context_window is required");
    }
    targets.push({
      provider,
      model,
      baseUrl: limits.baseUrl,
      contextWindow: config.modelLimits.contextWindow,
    });
  }
  for (const entry of limits.fallbacks ?? []) {
    if (entry.baseUrl === undefined) continue;
    targets.push({
      provider: resolveRuntimeProviderName(entry.name, registry),
      model: entry.model,
      baseUrl: entry.baseUrl,
      contextWindow: entry.contextWindow,
    });
  }
  if (voiceProvider?.baseUrl !== undefined) {
    const voice = {
      provider: resolveRuntimeProviderName(voiceProvider.name, registry),
      model: voiceProvider.model,
      baseUrl: voiceProvider.baseUrl,
      contextWindow: voiceProvider.contextWindow,
    };
    const known = registry ?? DEFAULT_PROVIDER_REGISTRY;
    const own = limits.baseUrl ?? config.providerRecord?.endpoint;
    const others = [
      ...[model, ...Object.keys(limits.models)].map((id) => ({
        provider,
        model: id,
        baseUrl: own,
      })),
      ...(limits.fallbacks ?? []).map((entry) => ({
        provider: resolveRuntimeProviderName(entry.name, registry),
        model: entry.model,
        baseUrl: entry.baseUrl ?? known.find(entry.name)?.endpoint,
      })),
    ];
    if (
      others.some(
        (other) =>
          other.provider === voice.provider &&
          other.model === voice.model &&
          other.baseUrl !== voice.baseUrl,
      )
    ) {
      throw new Error(
        "bob models: voice.provider names a model that the provider block names too, and bob.yaml and the provider registry do not give both the same address; models.json holds one address for a model. Give both the same base_url.",
      );
    }
    targets.push({ ...voice, beside: true });
  }
  if (targets.length === 0) throw new Error("bob models: provider.base_url is required");
  // The emitted adapter is CONSUMED from the row, never a literal: a new keyless
  // row reaches models.json with its own declared API, and a row that declares
  // none is refused rather than written as an OpenAI-compatible scaffold. Every
  // check runs BEFORE anything is written.
  for (const target of targets) {
    if (providerApiForRuntime(target.provider, registry) === undefined) {
      throw new Error(
        `bob models: provider "${target.provider}" declares no supported API — refusing to write a model scaffold for it.`,
      );
    }
  }
  const piDir = join(agentDir, ".pi-agent");
  const dir = lstatSync(piDir);
  if (!dir.isDirectory() || dir.isSymbolicLink()) {
    throw new Error(`bob models: refusing non-directory or symlink ${piDir}`);
  }
  const path = join(piDir, "models.json");
  let document: unknown = {};
  let hadComments = false;
  let mode = 0o600;
  let readFd: number | undefined;
  try {
    readFd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(readFd);
    if (!file.isFile() || file.nlink !== 1) {
      throw new Error(`bob models: refusing non-file, symlink, or hard-linked ${path}`);
    }
    mode = file.mode & 0o777;
    const content = readFileSync(readFd, "utf8")
      .replace(/^\uFEFF/, "")
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => {
        if (match[0] === '"') return match;
        hadComments = true;
        return "";
      })
      .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? match);
    try {
      document = JSON.parse(content);
    } catch {
      // The parser's message can quote the file, so it is left out.
      throw new Error(
        `bob models: ${path} is not valid JSON. Correct the file, then run the command again.`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    if (readFd !== undefined) closeSync(readFd);
  }
  if (!object(document) || (document.providers !== undefined && !object(document.providers))) {
    throw new Error(`bob models: invalid providers in ${path}`);
  }
  const providers = (document.providers ?? {}) as Record<string, unknown>;
  // The reserved-name check runs BEFORE the first write, over the COMPLETE map
  // the lenient parser above produced (a BOM, a `//` comment and a trailing
  // comma are all repaired), and over auth.json. A reserved entry present — or a
  // document bob cannot prove free of one — refuses with nothing written.
  assertNoReservedProviderEntries(piDir, reservedProviderNames(registry), {
    modelsProviders: providers,
  });
  for (const target of targets) {
    const known = Object.hasOwn(providers, target.provider);
    const current = known ? providers[target.provider] : {};
    if (!object(current) || (current.models !== undefined && !Array.isArray(current.models))) {
      throw new Error(`bob models: invalid provider ${target.provider} in ${path}`);
    }
    const models = (current.models ?? []) as unknown[];
    if (models.some((item) => !object(item) || typeof item.id !== "string")) {
      throw new Error(`bob models: invalid model entry in ${path}`);
    }
    const api = providerApiForRuntime(target.provider, registry);
    const update = { baseUrl: target.baseUrl, api };
    const rows = models as Record<string, unknown>[];
    const found = rows.some((item) => item.id === target.model);
    // When the provider has no address, pi can give a model without one that of the first model.
    const first = rows[0]?.baseUrl;
    if (
      target.beside &&
      current.baseUrl === undefined &&
      rows[0]?.id === target.model &&
      first !== undefined &&
      first !== target.baseUrl &&
      rows.some((item) => item.baseUrl === undefined)
    ) {
      throw new Error(
        `bob models: ${path} has models of ${target.provider} without a baseUrl, which can take the address of its first model. That is the voice model, and bob.yaml gives it another address. Give each of them a baseUrl there, then run the command again.`,
      );
    }
    const updated = models.map((item) =>
      (item as Record<string, unknown>).id === target.model
        ? { ...(item as object), ...update }
        : item,
    );
    if (!found) {
      updated.push(
        piOpenAiCompletionsModel({
          model: target.model,
          contextWindow: target.contextWindow,
        }),
      );
      Object.assign(updated[updated.length - 1] as object, update);
    }
    providers[target.provider] = {
      ...current,
      ...(known && target.beside ? {} : update),
      models: updated,
    };
  }
  document.providers = providers;
  const content = `${JSON.stringify(document, null, 2)}\n`;
  const temp = join(piDir, `.models.json-${randomUUID()}.tmp`);
  const writeFd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(writeFd, content);
    fchmodSync(writeFd, mode);
    renameSync(temp, path);
  } finally {
    try {
      closeSync(writeFd);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  if (hadComments) console.warn("bob models: comments in models.json were not preserved");
  return path;
}
