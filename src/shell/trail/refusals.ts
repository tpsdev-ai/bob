// refusals.ts — a gate that refuses a tool call before bob's trail listener
// runs leaves a reason here, under the call's id, for the `tool.no` line.

const refusals = new Map<string, string>();

export function noteToolRefusal(toolCallId: string, why: string): void {
  refusals.set(toolCallId, why);
}

export function takeToolRefusal(toolCallId: string): string | undefined {
  const why = refusals.get(toolCallId);
  refusals.delete(toolCallId);
  return why;
}
