// bob#579 slice 4 — the switch's two decisions outside one attempt.
import type { RunSession } from "./run.js";
export interface SwitchTarget {
  index: number;
  probe: boolean;
}

/** Move a refused prompt and its error back out of a kept session; the reason it could not, or undefined. */
export async function moveBack(
  kept: RunSession,
  remembered: string | null,
): Promise<string | undefined> {
  const tree = kept.sessionTree;
  if (tree === undefined) return "this session keeps no session tree";
  await kept.waitForIdle?.();
  const branch = tree.branch();
  let targetId: string | undefined;
  if (remembered === null) {
    // An empty session: its root user message is the way back (to its parent).
    targetId = branch.find((entry) => entry.parentId === null)?.id;
    if (targetId === undefined) return "the prompt has no root entry";
  } else {
    const at = branch.findIndex((entry) => entry.id === remembered);
    if (at === -1) return "the remembered entry is no longer on the branch";
    if (branch.slice(at + 1).some((entry) => entry.type === "compaction")) {
      return "a compaction came after the remembered entry";
    }
    // pi moves to the PARENT of a user message and of a custom message: name the
    // child to land on the entry itself.
    const rememberedEntry = branch[at];
    const parentTarget =
      rememberedEntry !== undefined &&
      ((rememberedEntry.type === "message" && rememberedEntry.message?.role === "user") ||
        rememberedEntry.type === "custom_message");
    if (parentTarget) {
      const child = branch[at + 1];
      if (child === undefined) return "the remembered entry has no child to move through";
      targetId = child.id;
    } else {
      targetId = remembered;
    }
  }
  let result: { cancelled: boolean };
  try {
    result = await tree.navigate(targetId);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  if (result.cancelled) return "an extension cancelled the move";
  const after = tree.leafId();
  if (remembered === null ? after !== null : after !== remembered) {
    return "the session did not land on the remembered entry";
  }
  return undefined;
}

/** The provider `choose` names next among those this turn has not tried. */
export function nextStep(
  choose: (tried: ReadonlySet<number>) => SwitchTarget | undefined,
  tried: ReadonlySet<number>,
): SwitchTarget | undefined {
  const next = choose(tried);
  return next === undefined || tried.has(next.index) ? undefined : next;
}
