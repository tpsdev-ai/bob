// refusals.ts — a gate that refuses a tool call before bob's trail listener
// runs leaves a reason here, under the call's id, for the `tool.no` line.
//
// ONE instance belongs to ONE session: the session factory makes it and hands
// the same one to that session's gate and its trail extension. A note stays
// until it is taken, or until the session's map is dropped.

export interface ToolRefusals {
  note(toolCallId: string, why: string): void;
  take(toolCallId: string): string | undefined;
}

/** A fresh refusal map for one session (the same one for its gate and trail). */
export function createToolRefusals(): ToolRefusals {
  const map = new Map<string, string>();
  return {
    note(toolCallId, why) {
      map.set(toolCallId, why);
    },
    take(toolCallId) {
      const why = map.get(toolCallId);
      map.delete(toolCallId);
      return why;
    },
  };
}
