/**
 * What is different about the chat when it is Director's: its session, the reply it is asked about, its two sheets, and how a
 * message reaches it. For any other chat it only registers the composer as the place Director can hand a brief to.
 */
import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { XIcon } from "lucide-react";

import type { PromptDelivery } from "../../domain/send-mode";
import { editPlacementProblem } from "../../domain/turn-redo";
import type { ComposerDraftActions } from "../composer/Composer";
import { DirectorFleetSheet } from "../director/DirectorFleetSheet";
import { DirectorProfileSheet } from "../director/DirectorProfileSheet";
import { useDirectorDestination, type DirectorPort } from "../director/DirectorScope";
import type { DirectorFleetChat } from "../director/director-state";
import { showErrorToast, showToast } from "../Notices";
import { sessionTitle } from "../session-format";
import type { OpenChat } from "./open-chat";

export type DirectorRoom = ReturnType<typeof useDirectorRoom>;

export function useDirectorRoom(
  { controller, store, sessionPath, summary, openGeneration, sendAllowed }: OpenChat,
  director: DirectorPort | null,
  isDirector: boolean,
  /** The message goes to a subagent, so there is no draft of the main agent to put a brief in. */
  toSubagent: boolean,
  composerDraftActions: RefObject<ComposerDraftActions | null>,
  modelLabel: string,
  openModelPicker: () => void,
) {
  const directorVisit = useMemo(() => ({}), [sessionPath, openGeneration]);
  const [directorProfileOpen, setDirectorProfileOpen] = useState(false);
  const [directorFleetOpen, setDirectorFleetOpen] = useState(false);
  useEffect(() => {
    if (isDirector && !sessionPath && director?.sessionPath) {
      void controller.openSession(director.sessionPath);
    }
  }, [isDirector, sessionPath, director?.sessionPath, controller]);
  useDirectorDestination(!isDirector && sessionPath ? {
    origin: { path: sessionPath, id: summary?.id, title: summary ? sessionTitle(summary) : "Conversation", visit: directorVisit },
    insert: (text) => {
      const state = store.getState();
      const editor = composerDraftActions.current;
      if (!editor || !sendAllowed || toSubagent || state.sessionPath !== sessionPath || state.isOpening ||
        state.openGeneration !== openGeneration || state.staleHistory) return "Open the original chat and choose its main agent first.";
      return editor.insertBrief(sessionPath, text);
    },
  } : null);
  const handleDirectorMentionChat = useCallback(
    (chat: DirectorFleetChat) => {
      const targetKey = sessionPath ?? "__director__";
      const snippet = `Regarding "${chat.title}" (${chat.path}): `;
      const problem = editPlacementProblem(composerDraftActions.current, targetKey, snippet);
      if (problem) showToast(problem, "error");
    },
    [sessionPath],
  );
  /** Sends to Director, with the reply it is asked about in front of the text. Starts its session when there is none. */
  const sendToDirector = async (
    text: string,
    images: { data: string; mimeType: string }[],
    target: string | null,
    onSaved: () => Promise<boolean> | void,
    delivery?: PromptDelivery,
  ): Promise<void> => {
    let promptText = text;
    let promptImages = images;
    const quoted = director?.pendingContext;
    if (quoted) {
      const originLabel = quoted.origin?.title
        ? `"${quoted.origin.title}"${quoted.origin.path ? ` (${quoted.origin.path})` : ""}`
        : "another chat";
      const snippet = quoted.source.text.trim().slice(0, 1600);
      promptText = `[Discussing reply from ${originLabel}]\n${snippet ? `> ${snippet.replace(/\n/g, "\n> ")}\n\n` : ""}${text}`;
      const quotedImgs = quoted.source.images
        .map((uri) => {
          const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(uri);
          return match ? { mimeType: match[1]!, data: match[2]! } : null;
        })
        .filter((img): img is { data: string; mimeType: string } => img !== null);
      if (quotedImgs.length > 0) {
        promptImages = [...quotedImgs, ...images].slice(0, 8);
      }
    }
    let resolvedTarget = target && target !== "__director__" ? target : sessionPath;
    if (!resolvedTarget && director) {
      resolvedTarget = await director.ensureSession();
      await controller.openSession(resolvedTarget);
    }
    await controller.sendPrompt(
      promptText,
      promptImages,
      resolvedTarget,
      // Only a saved message has used the quote up: cleared before sending,
      // it was lost when Director could not be reached, and the restored
      // text went out on the next try without what it was asking about.
      () => {
        if (quoted) director?.clearPendingContext(quoted);
        return onSaved();
      },
      delivery,
    );
  };
  const quote = isDirector && director?.pendingContext ? (
    <div
      data-testid="director-quoted-source"
      className="mx-3 mb-1.5 flex min-w-0 items-start gap-2 rounded-lg bg-surface-1 px-3 py-2 ring-1 ring-inset ring-border-subtle"
    >
      <div className="min-w-0 flex-1">
        <div className="truncate text-[0.75rem] font-semibold text-foreground">
          From {director.pendingContext.origin?.title || "another chat"}
          {director.pendingContext.source.images.length > 0
            ? ` · ${director.pendingContext.source.images.length} ${director.pendingContext.source.images.length === 1 ? "image" : "images"}`
            : ""}
        </div>
        {director.pendingContext.source.text ? (
          <div className="mt-0.5 line-clamp-2 text-[0.8125rem] text-muted-foreground">
            {director.pendingContext.source.text}
          </div>
        ) : null}
      </div>
      <button
        type="button"
        aria-label="Remove quoted reply"
        data-testid="director-quoted-dismiss"
        onClick={() => director.clearPendingContext()}
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground active:bg-surface-2"
      >
        <XIcon aria-hidden className="size-4" />
      </button>
    </div>
  ) : null;
  const sheets = isDirector ? (
    <>
      <DirectorProfileSheet
        open={directorProfileOpen}
        onOpenChange={setDirectorProfileOpen}
        modelLabel={modelLabel}
        onOpenModelPicker={() => {
          if (!sessionPath && director) {
            void director
              .ensureSession()
              .then((path) => controller.openSession(path))
              .then(openModelPicker)
              .catch((err) => showErrorToast(err));
            return;
          }
          openModelPicker();
        }}
      />
      <DirectorFleetSheet
        open={directorFleetOpen}
        onOpenChange={setDirectorFleetOpen}
        onMentionChat={handleDirectorMentionChat}
      />
    </>
  ) : null;
  return { sendToDirector, quote, sheets, setDirectorProfileOpen, setDirectorFleetOpen };
}
