/** Questions that wait for the reader: this chat's own, asked on the computer, and one of another chat. Owns the sheet they are answered in. */
import { useCallback, useEffect, useRef, useState } from "react";

import type { OmpSessionSummary } from "../../domain/protocol";
import { pendingQuickQuestion } from "../parts/run-summary";
import { sessionStatus } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { LazyMount } from "../ui/LazyMount";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import type { OpenChat } from "./open-chat";

// Dynamic on purpose: a static import would put the sheet in the chat's first load (scripts/deploy/verify-perf.mjs).
const LazyAnswerSheet = lazy(async () => {
  const module = await import("../sessions/AnswerSheet");
  return { default: module.AnswerSheet };
});

export type Questions = ReturnType<typeof useQuestions>;

function questionKey(session: OmpSessionSummary): string | null {
  const ask = session.pendingAsk;
  return ask ? JSON.stringify([session.path, ask.id ?? ask.question, ask.index]) : null;
}

export function useQuestions({ controller, store, sessionPath, summary, messages, ownerKind }: OpenChat) {
  const [answerOpen, setAnswerOpen] = useState(false);
  /** The other chat whose question is open here. */
  const [answerPath, setAnswerPath] = useState<string | null>(null);
  const [dismissedAsks, setDismissedAsks] = useState<readonly string[]>([]);
  const elsewhereAsk = useStoreValue(store, (s) => s.sessions.find(row => {
    if (row.path === sessionPath || !row.pendingAsk) return false;
    const key = questionKey(row);
    return key !== null && !dismissedAsks.includes(key);
  }) ?? null);
  const elsewhereAnswerSession = useStoreValue(store, (s) =>
    answerPath ? (s.sessions.find(row => row.path === answerPath) ?? null) : null);
  const elsewhereAnswerPath = elsewhereAnswerSession?.path ?? null;
  const elsewhereAskKey = elsewhereAsk && questionKey(elsewhereAsk);
  useEffect(() => {
    if (answerPath && !elsewhereAnswerSession) setAnswerPath(null);
  }, [answerPath, elsewhereAnswerSession]);
  const answerChat = useCallback((path: string) => {
    if (store.getState().sessions.some(row => row.path === path)) setAnswerPath(path);
    else void controller.openSession(path);
  }, [store, controller]);
  const openQuestionSheet = useCallback(() => setAnswerOpen(true), []);
  const refreshQuestions = useCallback(() => {
    // Where active, question polling owns background errors. An accepted answer's
    // opportunistic refresh must not leak a rejection from a void callback.
    void controller.loadSessions().catch(() => undefined);
  }, [controller]);
  const hasNativeRequest = useStoreValue(store, (s) => s.extensionDialogs.pending.length > 0);
  // The exact request is the only in-chat surface for routed questions.
  // A listing can still say Waiting after the desktop accepts an answer.
  const questionOwner = ownerKind ?? summary?.sessionState?.owner.kind;
  const nativeQuestionRoute = hasNativeRequest || questionOwner === "child" || questionOwner === "bridge"
    || (questionOwner === undefined && summary?.bridge === true);
  const filePendingAsk = nativeQuestionRoute ? undefined : summary?.pendingAsk;

  // A single-select question is answered by the quick-reply chips in the chat
  // flow itself; opening the modal sheet on top would hide them.
  const quickAskVisible = pendingQuickQuestion(messages, filePendingAsk) !== null;

  // A needs-input notification reopens a routed question in its own sheet,
  // or the listing's fallback if only the file question is available.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const state = window.history.state as Record<string, unknown> | null;
    const isNeedsInputTap = state?.notificationKind === "needs_input";
    if (isNeedsInputTap && (nativeQuestionRoute || filePendingAsk)) {
      if (nativeQuestionRoute) window.dispatchEvent(new CustomEvent("extension-dialog:show"));
      else if (!quickAskVisible) setAnswerOpen(true);
      // Clear notificationKind so back/forth nav does not re-trigger
      try {
        const nextState = { ...state };
        delete nextState.notificationKind;
        window.history.replaceState(nextState, "", window.location.href);
      } catch { }
    }
  }, [filePendingAsk, quickAskVisible, nativeQuestionRoute]);

  // Without a routed request, keep the listing fallback for file-only questions.
  const laptopAsk = !nativeQuestionRoute && summary !== null && sessionStatus(summary) === "waiting";
  const laptopAskKey = laptopAsk && filePendingAsk
    ? `${summary.path}\u0000${filePendingAsk.id ?? filePendingAsk.question ?? ""}\u0000${filePendingAsk.index ?? 0}`
    : null;
  const localAnswerOpen = laptopAsk && answerOpen;
  const answerSheetOpen = localAnswerOpen || elsewhereAnswerPath !== null;
  const shownLaptopAskRef = useRef<string | null>(null);
  useEffect(() => {
    if (!laptopAsk) {
      setAnswerOpen(false);
      return;
    }
    if (laptopAskKey === null || shownLaptopAskRef.current === laptopAskKey) return;
    shownLaptopAskRef.current = laptopAskKey;
    if (!quickAskVisible) setAnswerOpen(true);
  }, [laptopAsk, laptopAskKey, quickAskVisible]);

  // A question asked on the computer lives in the listing, not the chat stream,
  // and the next one is to follow an answer at once.
  useEffect(() => laptopAsk ? controller.browseSessions() : undefined, [laptopAsk, controller]);
  const sheet = (
    <LazyMount open={answerSheetOpen} onClose={() => { setAnswerOpen(false); setAnswerPath(null); }}>
      <LazyAnswerSheet
        key={elsewhereAnswerPath ?? laptopAskKey}
        session={elsewhereAnswerPath !== null ? elsewhereAnswerSession : summary}
        open={answerSheetOpen}
        onOpenChange={(open) => {
          if (!open) {
            setAnswerOpen(false);
            setAnswerPath(null);
          }
        }}
        onSent={refreshQuestions}
        onOpenSession={() => {
          const targetPath = elsewhereAnswerPath;
          setAnswerOpen(false);
          setAnswerPath(null);
          if (targetPath) {
            void controller.openSession(targetPath);
          } else {
            window.dispatchEvent(new CustomEvent("extension-dialog:show"));
          }
        }}
      />
    </LazyMount>
  );
  return {
    hasNativeRequest,
    filePendingAsk,
    laptopAsk,
    localAnswerOpen,
    openQuestionSheet,
    refreshQuestions,
    elsewhereAsk,
    answerElsewhere: () => setAnswerPath(elsewhereAsk?.path ?? null),
    /** Answer the question of another chat without leaving this one. */
    answerChat,
    dismissElsewhere: () => { if (elsewhereAskKey) setDismissedAsks(previous => [...previous.slice(-31), elsewhereAskKey]); },
    sheet,
  };
}
