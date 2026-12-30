/** Director's visible actions. Keep the original calls in the chat for replay and diagnostics. */
import type { UiMessage, UiPart } from "@/domain/messages";
import { isJsonObject } from "@/domain/protocol";

type Tool = Extract<UiPart, { kind: "tool" }>;

export function isDirectorToolPart(part: { kind: string; name?: string }): boolean {
  return part.kind === "tool" && part.name?.startsWith("pulse_") === true;
}

export function draftReceipt(output = "") {
  return {
    id: /as draft (d\d+) for/.exec(output)?.[1],
    path: /^path: (\S.*\.jsonl)$/m.exec(output)?.[1],
    title: /as draft d\d+ for "(.+)"\. Not sent\./.exec(output)?.[1],
  };
}

/** The extension names chats by the last eight digits before .jsonl, not by their display title. */
function sameTarget(target: unknown, retry: unknown, path: string): boolean {
  if (typeof target !== "string" || !target.trim()) return false;
  const id = target.trim().toLowerCase();
  if (/^[\da-f]{8}$/.test(id)) return path.toLowerCase().endsWith(`${id}.jsonl`);
  return target.trim() === path || (target === retry && !id.endsWith(".jsonl"));
}

function recovered(attempt: Tool, retry: Tool): boolean {
  if (attempt.name !== retry.name || !retry.output) return false;
  const a = attempt.args, b = retry.args;
  if (!isJsonObject(a) || !isJsonObject(b)) return false;
  switch (attempt.name) {
    case "pulse_draft_message": {
      const { id, path } = draftReceipt(retry.output);
      return !!id && !!path && typeof a.message === "string" && !!a.message && a.message === b.message &&
        sameTarget(a.sessionPath, b.sessionPath, path);
    }
    case "pulse_start_chat":
      // A rejected model name is safe to coalesce. Delivery errors are not:
      // starting the chat may have succeeded even if its first message failed.
      return !!attempt.output?.startsWith("There is no model") && retry.output.startsWith("Started a new chat in ") &&
        !!a.cwd && ["cwd", "computer", "worktree", "initialMessage", "draft", "thinking", "speed"].every(key => a[key] === b[key]);
    case "pulse_remember":
      return !!attempt.output?.startsWith("There is no chat") && /^r\d+ suggested \(version /.test(retry.output) &&
        !!a.quote && a.quote === b.quote && a.scope === b.scope && a.kind === b.kind &&
        (a.text === b.text || !b.sessionPath);
    default:
      return false;
  }
}

/** Before grouping work: removing the card alone leaves a phantom failure in the reasoning fold. */
export function directorTranscript(messages: readonly UiMessage[]): readonly UiMessage[] {
  const attempts = new Set<Tool>();
  const hidden = new Set<Tool>();
  for (const message of messages) {
    if (message.role === "user") attempts.clear();
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.kind !== "tool" || !isDirectorToolPart(part)) continue;
      if (part.state === "error") attempts.add(part);
      if (part.state !== "ok") continue;
      for (const attempt of attempts) {
        if (!recovered(attempt, part)) continue;
        hidden.add(attempt);
        attempts.delete(attempt);
      }
    }
  }
  if (!hidden.size) return messages;
  return messages.flatMap(message => {
    if (!message.parts.some(part => part.kind === "tool" && hidden.has(part))) return [message];
    const parts = message.parts.filter(part => part.kind !== "tool" || !hidden.has(part));
    return parts.length || message.text || message.errorMessage ? [{ ...message, parts }] : [];
  });
}
