// refusals.ts — a gate that refuses a tool call before bob's trail listener
// runs leaves a reason here, under the call's id, for the `tool.no` line.
//
// The map belongs to ONE pi session: it is handed to that session's trail
// extension, so nothing stays behind for a call that never ends.

export interface ToolRefusals {
  note(toolCallId: string, why: string): void;
  take(toolCallId: string): string | undefined;
}

const bySession = new WeakMap<object, Map<string, string>>();

/** The refusal notes of one pi session (the same map for its gate and trail). */
export function toolRefusalsFor(session: object): ToolRefusals {
  let notes = bySession.get(session);
  if (notes === undefined) {
    notes = new Map();
    bySession.set(session, notes);
  }
  const map = notes;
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
