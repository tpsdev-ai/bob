// The `bob position adopt` command that a refusal names (#674). It must look at the
// agent that was refused, so it carries `--agents-root` when that agent's folder is
// not in the default one, and it must work when it is pasted into a shell.

import { dirname, resolve } from "node:path";

// The agents root of `bob position` without `--agents-root` (`src/cli.ts`).
export function defaultPositionAgentsRoot(): string {
  return `${process.env.HOME}/agents`;
}

const quoted = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

// `positionName` undefined: no grant says which position is approved. The operator puts the name in.
export function positionAdoptCommand(
  name: string,
  positionName: string | undefined,
  agentDir: string,
): string {
  const base = `bob position adopt ${name} --as ${positionName ?? quoted("<position>")}`;
  const agentsRoot = resolve(dirname(agentDir));
  if (agentsRoot === resolve(defaultPositionAgentsRoot())) return base;
  return `${base} --agents-root ${quoted(agentsRoot)}`;
}
