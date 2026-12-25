import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";

import { Button } from "@/components/ui/button";

import type { OmpSessionSummary } from "../../domain/protocol";
import { readPairingToken } from "../../platform/browser-storage";
import { EMPTY_EXTENSION_DIALOGS, markExtensionDialogDelivery, reduceExtensionDialogSnapshot, type AskContent, type ExtensionDialog, type ExtensionDialogResponse } from "../../runtime/extension-dialogs";
import { createOmpStore } from "../../runtime/omp-store";
import { DaemonApi } from "../../runtime/rpc-client";
import { startVisibleInterval } from "../../runtime/visible-interval";
import { AskRecord } from "../ask/AskRecord";
import { ExtensionDialogSheet } from "../chat/ExtensionDialogSheet";
import { SessionResources } from "../parts/SessionResources";
import { sessionTitle } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { BottomSheet, SheetError, SheetLoading } from "../ui/Sheet";

export interface AnswerSheetProps {
  session: OmpSessionSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSent?: () => void;
  /** From the list, where tapping a row answered in place: the way into the conversation itself. */
  onOpenSession?: () => void;
}

/** The question can be answered or withdrawn on the computer while it is open here. */
const REFRESH_MS = 2000;
const NONE: readonly ExtensionDialog[] = [];

/**
 * The question of a chat that is not on the screen, in the sheet its own chat
 * would show. WHY the same sheet: this one used to know only the listing's
 * copy of a question, a line of text and up to six labels, and sent the reader
 * to the computer for the rest.
 */
export function AnswerSheet({ session: current, open, onOpenChange, onSent, onOpenSession }: AnswerSheetProps): JSX.Element | null {
  // The list forgets the chat as it closes the sheet; the picks are kept for when it is opened again.
  const [session, setSession] = useState(current);
  if (current && current !== session) setSession(current);
  const path = session?.path ?? null;
  const credential = readPairingToken();
  // One for every chat: the sheet keeps what was picked by its chat and question. A new pairing starts over.
  const store = useMemo(() => createOmpStore(), [credential]); // eslint-disable-line react-hooks/exhaustive-deps
  const pending = useStoreValue(store, (state) => state.sessionPath === path ? state.extensionDialogs.pending : NONE);
  // An answer of unknown delivery still needs the reader; one that is with the agent does not.
  const isAsking = pending.some((dialog) => dialog.delivery !== "handoff");
  const [read, setRead] = useState<{ path: string; asked: AskContent | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef({ onOpenChange, onSent });
  latest.current = { onOpenChange, onSent };

  useLayoutEffect(() => {
    store.setState({ sessionPath: path, extensionDialogs: EMPTY_EXTENSION_DIALOGS });
    setRead(null);
    setError(null);
  }, [store, path]);

  useEffect(() => {
    if (!open || !path) return;
    const controller = new AbortController();
    let isReading = false;
    const refresh = async (): Promise<void> => {
      if (isReading) return;
      isReading = true;
      const before = store.getState().extensionDialogs;
      try {
        const { requests, asked } = await new DaemonApi(credential).openAsks(path, controller.signal);
        if (controller.signal.aborted) return;
        store.getState().setExtensionDialogs((state) => reduceExtensionDialogSnapshot(state, { type: "extension_dialog_snapshot", requests }, Date.now(), before));
        setRead({ path, asked });
        setError(null);
      } catch (failure: unknown) {
        // What is on the screen stays: the next look may succeed.
        if (!controller.signal.aborted) setError(humanizeDaemonError(failure));
      } finally {
        isReading = false;
      }
    };
    void refresh();
    const stop = startVisibleInterval(() => { void refresh(); }, REFRESH_MS, { tickOnShow: true });
    return () => { controller.abort(); stop(); };
  }, [open, path, store, credential, attempt]);

  const controller = useMemo(() => ({
    getStore: () => store,
    answerExtensionDialog: async (id: string, response: ExtensionDialogResponse, chat?: string | null): Promise<void> => {
      if (!chat || readPairingToken() !== credential) throw new Error("That question belongs to another computer.");
      await new DaemonApi(credential).answerDialog(chat, id, response);
      if (store.getState().sessionPath !== chat) return;
      store.getState().setExtensionDialogs((state) => markExtensionDialogDelivery(state, id, "handoff"));
      latest.current.onSent?.();
    },
  }), [store, credential]);

  const close = useCallback(() => latest.current.onOpenChange(false), []);
  // Answered here or there, the sheet has done its work.
  const wasAsking = useRef<string | null>(null);
  useEffect(() => {
    if (isAsking) wasAsking.current = path;
    else if (open && wasAsking.current !== null && wasAsking.current === path) {
      wasAsking.current = null;
      close();
    }
  }, [isAsking, open, path, close]);

  if (!session) return null;
  const title = sessionTitle(session);
  const openChat = onOpenSession ? (
    <Button type="button" variant="ghost" size="sm" className="min-h-11 px-2 text-ui text-primary-text" data-testid="answer-open-session" onClick={onOpenSession}>Open chat</Button>
  ) : null;
  const loaded = read?.path === path ? read : null;
  const asked = loaded?.asked;
  return (
    <>
      <ExtensionDialogSheet controller={controller} chat={{ title, action: openChat, isOpen: open, onClose: close }} />
      <BottomSheet open={open && !isAsking} onOpenChange={onOpenChange} title={asked && asked.questions.length > 1 ? `${asked.questions.length} questions` : "Question"} description={title} headerActions={openChat} testId="answer-sheet">
        <SessionResources sessionPath={path}>
          <div className="space-y-4 pb-2">
            {asked ? (
              <>
                <Notice tone="info" testId="answer-on-computer">This chat runs in a terminal that Pulse isn't linked to, so its question is answered there.</Notice>
                <AskRecord asked={asked} />
              </>
            ) : loaded ? (
              <p className="text-body text-muted-foreground" data-testid="answer-gone">{pending.length ? "Your answer is with the agent." : "Nothing is waiting for an answer here any more."}</p>
            ) : error ? (
              <SheetError message={error} onRetry={() => { setError(null); setAttempt((count) => count + 1); }} />
            ) : (
              <>
                {session.pendingAsk?.question ? <p className="text-title font-semibold text-foreground">{session.pendingAsk.question}</p> : null}
                <SheetLoading label="Loading the question…" />
              </>
            )}
          </div>
        </SessionResources>
      </BottomSheet>
    </>
  );
}
