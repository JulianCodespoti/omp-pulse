import type { UiMessage, UiPart } from "./messages";

type Dialog = { title: string; toolCallId?: string; parentToolCallId?: string; planFilePath?: string };

/** The start of the plan question Pulse's own helper asks (extensions/omp-pulse-child.ts). */
const PULSE_PLAN_TITLE = "Plan ready: ";

/** What a permission is for, from the call it gates: "bash: Run the migration, from eval". */
export function approvalSource(dialog: Dialog, messages: readonly UiMessage[], streaming: UiMessage | null): string | null {
  const call = (id: string | undefined): Extract<UiPart, { kind: "tool" }> | undefined => {
    if (!id) return undefined;
    for (const message of [streaming, ...messages.toReversed()]) {
      for (const part of message?.parts ?? []) if (part.kind === "tool" && part.callId === id) return part;
    }
    return undefined;
  };
  const tool = call(dialog.toolCallId);
  const parent = call(dialog.parentToolCallId);
  const own = tool ? [tool.name, tool.intent?.trim()].filter(Boolean).join(": ") : "";
  const via = dialog.parentToolCallId ? `from ${parent?.name ?? "a script"}` : "";
  const text = [own, via].filter(Boolean).join(", ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : null;
}

/**
 * The plan a question is about, as a path the file viewer opens. omp names it
 * absolutely, inside the session's own files, which the daemon serves only as
 * `local://`. Pulse's helper cannot attach a path, so its question uses the one
 * plan mode is on.
 */
export function planPath(dialog: Dialog, sessionPath: string | null, currentPlan: string | undefined): string | null {
  const named = dialog.planFilePath;
  if (named) {
    const local = sessionPath ? `${sessionPath.replace(/\.jsonl$/, "")}/local/` : null;
    return local && named.startsWith(local) ? `local://${named.slice(local.length)}` : named;
  }
  return dialog.title.startsWith(PULSE_PLAN_TITLE) ? currentPlan ?? null : null;
}
