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
  const position = positionName ?? quoted("<position>");
  const agentsRoot = resolve(dirname(agentDir));
  const root =
    agentsRoot === resolve(defaultPositionAgentsRoot())
      ? ""
      : ` --agents-root ${quoted(agentsRoot)}`;
  // A name can begin with a hyphen; only in this form bob does not take it for a flag.
  if (name.startsWith("-") || position.startsWith("-")) {
    return `bob position adopt --as=${position}${root} -- ${name}`;
  }
  return `bob position adopt ${name} --as ${position}${root}`;
}
