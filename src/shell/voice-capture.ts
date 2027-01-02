// bob#356: what an agent needs before bob accepts its `voice.capture: true`. resolveRunConfig
// asks it, so a refusal comes before a session is built.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PROFILE, DEFAULT_WAKE_NAME } from "../capabilities/reachy/config.js";
import { type ProviderFallbackEntry, parseBobYamlBlock, readBobYamlText } from "./bob-yaml.js";
import type { ResolvedCapability } from "./capability-loader.js";
import { readGooglePolicy } from "./google-broker/policy.js";
import { privateModelRefusal } from "./provenance-guard.js";

export function assertVoiceCapture(agent: {
  name: string;
  agentsRoot: string;
  hostRoot: string;
  capabilities: readonly ResolvedCapability[];
  voiceProvider: ProviderFallbackEntry | undefined;
}): void {
  const { name, agentsRoot, hostRoot, capabilities, voiceProvider } = agent;
  const refuse: (detail: string) => never = (detail) => {
    throw new Error(`bob: voice.capture: true ${detail} Or set voice.capture: false for ${name}.`);
  };
  const config = (capability: string) => capabilities.find((c) => c.name === capability)?.config;

  if (voiceProvider === undefined) {
    refuse(
      `needs voice.provider, the local model that answers voice turns. Set it, then run bob models ${name}.`,
    );
  }

  const reachy = config("reachy");
  if (reachy === undefined) refuse("needs the reachy capability. Add it to capabilities.");
  const { profile = DEFAULT_PROFILE } = reachy;
  if (profile !== "voice") refuse(`needs reachy.profile: voice, not ${profile}. Change it.`);
  const { wakeName } = reachy; // voice.wakeName
  if (wakeName !== DEFAULT_WAKE_NAME) {
    refuse(`needs voice.wakeName: ${DEFAULT_WAKE_NAME}, not ${wakeName}. Change it.`);
  }
  for (const pin of ["wakeModelSha256", "sttModelSha256"]) {
    if (reachy[pin] === undefined) {
      refuse(
        `needs reachy.${pin}, the sha256 of the model that the sidecar has installed. Set it as sidecar/reachy-voice/RUNBOOK.md says.`,
      );
    }
  }

  // What reachy records in Flair is private, so Flair's address passes the check that the
  // guard makes of the address of a private session's model.
  const flair = config("flair");
  if (flair !== undefined) {
    const endpoint = flair.url as string;
    const refusal = privateModelRefusal(
      {
        rows: [{ runtime: "flair", auth: { kind: "none" }, endpoint }],
        model: "flair",
        ratified: readGooglePolicy(hostRoot, name)?.lanModelPins ?? [],
      },
      { provider: "flair", baseUrl: endpoint, id: "flair" },
    );
    if (refusal !== undefined) {
      refuse(
        `needs a local Flair: ${refusal}. flair.url takes http://127.0.0.1:<port>, not localhost, or a private-network address that the host's Google policy lists.`,
      );
    }
  }

  // One microphone, one agent.
  for (const other of readdirSync(agentsRoot)) {
    if (other === name) continue;
    const path = join(agentsRoot, other, "bob.yaml");
    let voice: { capture?: unknown } | null | undefined;
    try {
      voice = parseBobYamlBlock(readBobYamlText(path), "voice") as typeof voice;
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      refuse(
        `is for one agent under ${agentsRoot}, and bob cannot tell whether ${path} sets it too (${message}). Correct that file.`,
      );
    }
    if (voice?.capture === true) {
      refuse(
        `is for one agent under ${agentsRoot}, and "${other}" has it too. Set it to false in ${path}.`,
      );
    }
  }
}
