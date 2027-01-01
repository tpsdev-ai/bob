// bob#675: the one check that a presence block's agentId is the agent's own name.
// The config's own validation (presence/config.ts) reports a missing or malformed
// agentId; this reports the one value that is well-formed but signed by the wrong
// agent, which would fail every heartbeat at runtime.

export function presenceIdentityProblem(
  config: Record<string, unknown>,
  name: string,
): string | undefined {
  const agentId = config.agentId;
  if (typeof agentId !== "string" || agentId === name) return undefined;
  return `bob.yaml presence.agentId is ${JSON.stringify(agentId)}, but this agent is ${JSON.stringify(name)}. Flair refuses a heartbeat that one agent signs for another, so every heartbeat would fail.`;
}
