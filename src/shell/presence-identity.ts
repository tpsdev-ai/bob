// bob#675: with presence enabled, presence.agentId has to be the agent's own name. A value that
// is missing or no text is left to the check of the block itself (src/capabilities/presence/config.ts).

export function presenceIdentityProblem(
  config: Record<string, unknown>,
  name: string,
): string | undefined {
  const agentId = config.agentId;
  if (typeof agentId !== "string" || agentId === name) return undefined;
  return `bob.yaml presence.agentId is ${JSON.stringify(agentId)}, but this agent is ${JSON.stringify(name)}. The heartbeats are signed as presence.agentId.`;
}
