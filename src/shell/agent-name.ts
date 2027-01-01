// The rule for an agent's name in src/shell/ (bob#638). The name is part of paths, of the name and the
// start command of a launchd or systemd service, and of system prompts, so it has no `.`,
// `/`, `<`, space or line break. Flair's agent-ID rule caps IDs at 64 characters.
export const AGENT_NAME = /^[a-z0-9-]{1,64}$/;
