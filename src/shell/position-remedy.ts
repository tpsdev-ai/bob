// The ONE text of the `bob position adopt` remedy a refusal names (#674).
//
// A refusal that tells the operator to re-adopt the agent is only useful when
// the command it prints looks at the agent that was refused. `bob position`
// resolves agents under `$HOME/agents` unless it is given `--agents-root`, so
// the printed command carries that flag whenever the agent lives elsewhere.

import { dirname } from "node:path";

// The default agents root `bob position` uses; `src/cli.ts` builds its two
// `position` commands from this same function.
export function defaultPositionAgentsRoot(): string {
  return `${process.env.HOME}/agents`;
}

// A POSIX-shell single-quoted word: everything literal, a single quote written
// as '\''.
function shellQuote(path: string): string {
  return `'${path.replace(/'/g, "'\\''")}'`;
}

// `bob position adopt <agent> --as <position>`, plus `--agents-root '<root>'`
// when the agent's folder is not under the default root.
export function positionAdoptCommand(name: string, positionName: string, agentDir: string): string {
  const base = `bob position adopt ${name} --as ${positionName}`;
  const agentsRoot = dirname(agentDir);
  if (agentsRoot === defaultPositionAgentsRoot()) return base;
  return `${base} --agents-root ${shellQuote(agentsRoot)}`;
}
