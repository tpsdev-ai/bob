// Bob shell — public surface.
//
// The shell is the wiring that every Bob-shaped agent shares:
// identity (Flair Ed25519 pair), mail consumer, Discord bridge, cron
// glue, and role loader. The "form" — soul, tools, model choice — is
// per-role config that gets fed into the shell at init time.
//
// PR-1 ships the type surface + role loader + a stub mail consumer.
// PR-2 will wire the Discord bridge + cron scheduler.

import type { ProviderName } from "./provider-registry.js";

export type BobRole =
  | "ea"
  | "jarvis"
  | "writer"
  | "reviewer"
  | "coder"
  | "qa"
  | "builder-local"
  | "custom";

export interface ProviderConfig {
  name: ProviderName;
  model: string;
  fallbacks?: string[];
}

export interface IdentityConfig {
  flair_url: string;
  key_file: string;
  pub_file: string;
}

export interface ChannelsConfig {
  // Legacy: `bob onboard` used to scaffold this block, but nothing reads it.
  // TPS mail is the `tps-mail` capability (bob#200); `bob doctor` FAILS an
  // agent that still declares channels.tps_mail without it.
  tps_mail?: {
    inbox: string;
  };
  discord?: {
    bot_token_file: string;
    listen_channel_ids: string[];
    reply_via: "webhook" | "bot";
  };
}

export interface CronEntry {
  name: string;
  schedule: string; // cron expression
  prompt: string;
}

export interface BobConfig {
  agent: {
    id: string;
    name: string;
    role: BobRole;
  };
  provider: ProviderConfig;
  identity: IdentityConfig;
  channels: ChannelsConfig;
  cron?: CronEntry[];
}

export { MAIL_TURN_ENV, MAIL_TURN_PARENT_ENV } from "../capabilities/tps-mail/prompt.js";
export { type AlignOptions, type AlignResult, runAlign } from "./align.js";
export {
  type Args,
  BOOLEAN_FLAGS,
  boolFlag,
  parseArgs,
  secondsFlagToMs,
  stringFlag,
  UsageError,
} from "./argv.js";
export {
  BobYamlError,
  lineOf,
  readAgentRole,
  readBlock,
  readCapabilities,
  readResident,
  readTools,
  type ToolsBlock,
} from "./bob-yaml.js";
export {
  appendBuildIdentity,
  type BuildInfo,
  buildIdentityLine,
  readBuildInfo,
} from "./build-info.js";
export type { BobCapabilityManifest, CatalogEntry } from "./capability.js";
export { BLESSED_CATALOG, lookupCapability } from "./capability-catalog.js";
export {
  type CapabilityResolution,
  capabilityConfigEnv,
  capabilityEnvVar,
  type ResolveCapabilitiesOptions,
  type ResolvedCapability,
  resolveCapabilities,
} from "./capability-loader.js";
export { resolveExtensionSource } from "./capability-resolve.js";
export {
  assertWebComposition,
  BOB_EXTENSION_DATA_CLASS,
  BOB_INJECTION_DATA_CLASS,
  BUILTIN_TOOL_DATA_CLASS,
  type CompositionView,
  capabilityDataClass,
  type DataClass,
  holdsWeb,
  STARTUP_CONTEXT_CLASS,
  WEB_CAPABILITY,
  WebCompositionError,
  webCompositionProblems,
} from "./data-class.js";
export type { DiscordClient, DiscordMessage } from "./discord-types.js";
export {
  type CheckStatus,
  type DoctorCheck,
  type DoctorOptions,
  type DoctorReport,
  formatReport,
  runDoctor,
} from "./doctor.js";
export type {
  EffectiveConfig,
  PositionDiff,
  ResolvedPositionFile,
} from "./effective-config.js";
export {
  ADMIN_PASS_ENV,
  adminPassPath,
  checkFlairRegistration,
  FlairAdminCredentialError,
  type FlairFetch,
  type FlairPairOptions,
  type FlairPairResult,
  type FlairRegistration,
  flairPair,
  OPS_TARGET_ENV,
  type RegistrationOutcome,
  type RegistrationState,
  registerWithFlair,
  resolveFlairAdminPass,
  resolveFlairOpsUrl,
  takeFlairAdminPassFromEnv,
  verifyRegisteredWithFlair,
} from "./flair-pair.js";
export {
  describeProvisioning,
  operatorSelectedFlairUrl,
  type ProvisionFlairIdentityOptions,
  type ProvisionFlairIdentityResult,
  provisionFlairIdentity,
  type SyncFlairSoulOptions,
  syncFlairSoul,
} from "./flair-provision.js";
export {
  type PushSoulOptions,
  pushSoulToFlair,
  readFlairSoul,
  SOUL_DIVERGENCE_BACKUP,
  SOUL_KEY_NAME,
  SOUL_KEY_PERSONA,
  SOUL_KEY_ROLE,
  type SoulPushResult,
  soulPathFor,
} from "./flair-soul.js";
export {
  BINDING_MARKER,
  baselinePath,
  bindingMarkerPath,
  defaultHostRoot,
  grantPath,
  type HostGrant,
  type PositionBindingMarker,
  type RatifiedSnapshot,
  readBaseline,
  readBindingMarker,
  readGrant,
  writeBaseline,
  writeBindingMarker,
  writeGrant,
} from "./host-grant.js";
export {
  DEFAULT_FLAIR_URL,
  type InitOptions,
  type InitResult,
  initAgent,
  STAMPED_CAPABILITIES,
  stampedToolAllowlist,
} from "./init.js";
export {
  type LoginDeps,
  runLogin,
  runLogout,
  type StoredProviders,
  SUBSCRIPTION_PROVIDERS,
  storedCredentialProviders,
  subscriptionCredentialCheck,
} from "./login.js";
export {
  createTpsMailConsumer,
  type DurableIo,
  durableWrite,
  launcherTurnRunner,
  MailConsumer,
  type MailConsumerOptions,
  type MailConsumerStats,
  type MailMessage,
  readTpsMailIdentity,
  type TpsMailIdentity,
  type TpsMailRuntimeOptions,
  type TurnOutcome,
  type TurnRunner,
  tpsMailStatsPath,
} from "./mail-consumer.js";
export {
  type OnboardOptions,
  type OnboardResult,
  runOnboard,
  type SessionRunner,
} from "./onboard.js";
export {
  EMPTY_OVERRIDES,
  initOverrideRepo,
  loadOverrides,
  type Overrides,
  overridesDir,
  resolvePositionFiles,
  validateOverrides,
} from "./overrides.js";
export {
  type PersistentHandle,
  type RunPersistentOptions,
  runPersistent,
  startPersistent,
} from "./persistent.js";
export { defaultPositionAgentsRoot, positionAdoptCommand } from "./position-remedy.js";
export {
  type AdoptOptions,
  type AdoptResult,
  adoptAgent,
  type BindHooks,
  type BindStep,
  type EffectiveSettings,
  type HireOptions,
  type HireResult,
  hireAgent,
  positionDiff,
  readPositionMarker,
  resolveAdoptedConfig,
} from "./position-runtime.js";
export {
  DEFAULT_POSITIONS_ROOT,
  type LoadedPosition,
  loadPosition,
  type PositionFileSpec,
  type PositionManifest,
  positionHash,
  validateManifest,
} from "./positions.js";
export { loadRole, type RoleTemplate } from "./role-loader.js";
export {
  type ActiveToolSource,
  assertAllowedToolsActive,
  assertCapabilitiesLoaded,
  createPiRunSession,
  type ExtensionErrorSource,
  LaunchArgError,
  type LaunchOptions,
  type MailTurnInputReadOptions,
  type MailTurnLaunchOptions,
  mailTurnParentPid,
  mapBobProviderToPi,
  parseLaunchArgs,
  type ResolvedRunConfig,
  type ResolveRunConfigOptions,
  type RunOptions,
  type RunResult,
  type RunSession,
  type RunSessionConfig,
  type RunSessionFactory,
  readAgentToolPolicy,
  readMailTurnInput,
  resolveAgentToolPolicy,
  resolveRunConfig,
  runAgent,
  runLaunch,
  runMailTurnLaunch,
  type SessionManagerLike,
  watchParent,
} from "./run.js";
export {
  type CommandRunner,
  detectPlatform,
  down,
  type InstallServiceOptions,
  installService,
  type LaunchctlRunner,
  type LifecycleOptions,
  plistPath,
  type RenderPlistOptions,
  type RenderServiceOptions,
  renderPlist,
  renderSystemdUnit,
  restart,
  type ServiceOpsDeps,
  type ServicePlatform,
  serviceLabel,
  servicePath,
  systemdUnitName,
  systemdUnitPath,
  up,
} from "./service.js";
export {
  type AuditExtensions,
  type AuditOutcome,
  type AuditSession,
  auditOrExit,
  auditToolSources,
  auditWebSession,
  createBobRuntimeFactory,
  installSessionAudits,
  isolatedLoaderOptions,
  isolatedSettings,
  promptSession,
  runInteractiveSession,
  SETUP_TOOL_POLICY,
  type SessionDeps,
} from "./session.js";
export { runTalk, type TalkOptions } from "./talk.js";
export {
  applyMailTurnPolicy,
  auditToolNames,
  knownToolNames,
  MAIL_TURN_ALLOWED_TOOLS,
  PI_BUILTIN_TOOLS,
  RESIDENT_EGRESS_TOOLS,
  RESIDENT_EXCLUDED_TOOLS,
  type ResolveToolPolicyOptions,
  type RoleToolCeiling,
  residentDroppedTools,
  residentDroppedWebTools,
  resolveToolNames,
  resolveToolPolicy,
  type ToolNameAudit,
  type ToolNameProblem,
  type ToolPolicy,
} from "./tool-allowlist.js";
