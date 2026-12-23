/** What the workspace panel may do to the open chat. */
import { useCallback, useMemo, type RefObject } from "react";

import type { UiMessage } from "../../domain/messages";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { ComposerDraftActions } from "../composer/Composer";
import { showToast } from "../Notices";
import { useProvideWorkspaceHost, type WorkspaceHost } from "../tools/workspace-host";

export function useWorkspaceActions(
  controller: OmpSessionController,
  handleJump: (entryId: string) => void,
  handleBranched: (newPath: string) => void,
  editMessage: (message: UiMessage) => void,
  composerDraftActions: RefObject<ComposerDraftActions | null>,
): void {
  // A tree move reloads only this conversation. Prepared text uses the same
  // review inbox as native extensions, preserving any draft already being typed.
  const handleMovedHere = useCallback(
    (target: string, editorText?: string, askReanswerCommitted = false) => {
      if (controller.getStore().getState().sessionPath !== target) return;
      showToast(askReanswerCommitted ? "Answer updated, continuing" : "Moved back here");
      void controller.reloadBranch();
      if (editorText) {
        try { controller.prepareEditorDraft(target, editorText); }
        catch { showToast("History changed, but prepared text could not be saved", "error"); }
      }
    },
    [controller],
  );
  // The workspace tabs live outside this screen (App mounts the panel) but
  // act on this chat: jumping, opening a branch, moving back in place,
  // drafting an agent reply.
  const workspaceHost = useMemo<WorkspaceHost>(() => ({
    controller,
    jumpTo: handleJump,
    onBranched: handleBranched,
    editMessage,
    onMovedHere: handleMovedHere,
    prepareAgentResponse: (target, context) => {
      if (controller.getStore().getState().sessionPath !== target) return "The main session changed. Reopen this agent and try again.";
      const composer = composerDraftActions.current;
      return composer ? composer.prepareAgentResponse(target, context) : "The composer isn’t available. Close the workspace and try again.";
    },
  }), [controller, handleJump, handleBranched, editMessage, handleMovedHere]);
  useProvideWorkspaceHost(workspaceHost);
}
