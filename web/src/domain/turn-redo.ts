/**
 * Try again belongs only to the newest confirmed turn at the live end of
 * history. Editing is independent: any saved user entry can start a branch.
 */
import type { UiMessage } from "./messages";

export type RedoKind = "in-place" | "branch";

export interface RedoPlan {
  kind: RedoKind;
  /** Session-file entry of the user message the turn starts at. */
  entryId: string;
  prompt: UiMessage;
  /** The newest words of the agent after the prompt: the reply Try again sits under. */
  replyId: string | null;
  /** A turn is running, the session cannot be written from here, or the daemon is unreachable. */
  disabled: boolean;
}

export function redoKind(canWriteInPlace: boolean): RedoKind {
  return canWriteInPlace ? "in-place" : "branch";
}

export function planRedo(
  messages: readonly UiMessage[],
  ctx: { atHead: boolean; running: boolean; sendAllowed: boolean; offline: boolean; canWriteInPlace: boolean },
): RedoPlan | null {
  if (!ctx.atHead) return null;
  let at = messages.length - 1;
  while (at >= 0 && messages[at]!.role !== "user") at--;
  const prompt = messages[at];
  const entryId = prompt?.sourceEntryId;
  if (!prompt || !entryId) return null;
  const hasImages = prompt.parts.some((part) => part.kind === "image") || (prompt.localAttachmentCount ?? 0) > 0;
  if (!prompt.text.trim() && !hasImages) return null;
  let replyId: string | null = null;
  for (let i = messages.length - 1; i > at && !replyId; i--) {
    const { id, role, text, customType } = messages[i]!;
    // Same rule as reply-actions.ts hasReplyActions; a value import would break the plain-node tests that load this file.
    if (role === "assistant" && customType === undefined && text.trim()) replyId = id;
  }
  return {
    kind: redoKind(ctx.canWriteInPlace),
    entryId,
    prompt,
    replyId,
    disabled: ctx.running || !ctx.sendAllowed || ctx.offline,
  };
}

/**
 * The problem placing a prompt in the composer, or null once it is there.
 * `placeForEdit` reports SUCCESS as null, so an absent composer must be told
 * apart from it explicitly: `placeForEdit(...) ?? fallback` turned every
 * success into the fallback message.
 */
export function editPlacementProblem(
  composer: { placeForEdit(sessionPath: string, text: string): string | null } | null | undefined,
  sessionPath: string,
  text: string,
): string | null {
  if (!composer) return "The composer isn’t ready yet. Try again.";
  return composer.placeForEdit(sessionPath, text);
}
