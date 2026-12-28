// The one rule for an agent's name: it is a filesystem path component, so it
// stays strict-safe. Shared by `bob init` and the audit trail (bob#625).
export const AGENT_NAME = /^[a-z0-9-]+$/;
