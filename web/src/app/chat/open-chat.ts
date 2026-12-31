/**
 * The chat on the screen, as its other parts are told of it (`chat/*`, ChatScreen).
 *
 * One object, so that no part subscribes to the store again for something the screen already holds. It is made anew on every
 * render: take what you need out of it, and never put the object itself in a dependency list.
 */
import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { slotOf } from "../../domain/messages";
import { isRunMessage } from "../../domain/timeline";
import { readPairingToken } from "../../platform/browser-storage";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import {
  selectSessionAuthority,
  selectSessionCapability,
  selectSessionTurn,
  type OmpStore,
  type OmpStoreApi,
} from "../../runtime/omp-store";
import { useStoreValue } from "../store-hooks";

export type OpenChat = ReturnType<typeof useOpenChat>;

/** Moving the chat to the computer: the one request that is given up as soon as the chat is left. */
export type LaptopOpenAttempt = { poll: AbortController; current: () => boolean };

// Slice helper that keeps a stable reference via shallow equality.
// `useStoreValue` subscribes per-selector, so 12 selectors run per streaming
// token even when only `streamingMessage` changed. Combining related slices into
// one subscription and returning the previous object when all fields are
// `Object.is` equal reduces selector invocations from ~12 to 3 per token.
export function useStoreSlice<T>(
  store: OmpStoreApi,
  selector: (state: OmpStore) => T,
  equal: (a: T, b: T) => boolean,
): T {
  const prevRef = useRef<T | null>(null);
  const hasPrev = useRef(false);
  const read = () => {
    const next = selector(store.getState());
    if (hasPrev.current && equal(prevRef.current as T, next))
      return prevRef.current as T;
    prevRef.current = next;
    hasPrev.current = true;
    return next;
  };
  return useSyncExternalStore(store.subscribe, read, read);
}

export function useOpenChat(controller: OmpSessionController) {
  const store = controller.getStore();
  const chatVisit = useRef(0);
  const laptopOpenRequest = useRef<LaptopOpenAttempt | null>(null);
  useLayoutEffect(() => {
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.sessionPath !== previous.sessionPath || state.openGeneration !== previous.openGeneration) {
        chatVisit.current++;
        laptopOpenRequest.current?.poll.abort();
      }
    });
    return () => {
      chatVisit.current++;
      laptopOpenRequest.current?.poll.abort();
      laptopOpenRequest.current = null;
      unsubscribe();
    };
  }, [store]);
  const captureVisit = useCallback(() => {
    const visit = chatVisit.current;
    const path = store.getState().sessionPath;
    const credential = readPairingToken();
    // Path equality alone accepts a late response after leaving and returning.
    return () => visit === chatVisit.current &&
      store.getState().sessionPath === path && readPairingToken() === credential;
  }, [store]);
  // Combined slices: 3 subscriptions instead of 12, so a streaming token that
  // only touches `streamingMessage` no longer re-runs 10 unrelated selectors.
  //
  // INVARIANT: this screen subscribes to FACTS about the streaming message
  // (present / has text / visible), never to the message itself. Every
  // streamed frame publishes a new `streamingMessage`; subscribing to it here
  // re-rendered the whole screen at frame rate — header, composer, ThumbNav,
  // `TranscriptMessage` and `LiveWorkFold` own that subscription instead, so
  // only the live bubble or live run renders per token.
  const transcriptSlice = useStoreSlice(
    store,
    (s) => {
      const live = s.streamingMessage;
      const prose = live && !isRunMessage(live) && (live.text || live.parts.length || live.errorMessage || live.stopReason === "error") ? live : null;
      return {
        messages: s.messages,
        // Only the initial shape is needed to create a keyed row. The live
        // subscription inside it supplies all subsequent text revisions.
        prose,
        openingThought: live?.parts[0]?.kind === "thinking" && !prose ? live : null,
        streamingPresent: live !== null,
        streamingTool: live?.parts.at(-1)?.kind === "tool",
        streamingVisible: !!live && (!!live.text || live.parts.length > 0 || !!live.errorMessage || live.stopReason === "error"),
        turn: selectSessionTurn(s, s.sessionPath ?? ""),
        sendAllowed: selectSessionCapability(s, s.sessionPath ?? "", "send") !== false,
        stopAllowed: selectSessionCapability(s, s.sessionPath ?? "", "stop") !== false,
        partialText: s.partialLine?.text ?? null,
        isOpening: s.isOpening,
      };
    },
    (a, b) =>
      a.messages === b.messages &&
      (a.openingThought ? slotOf(a.openingThought) : null) === (b.openingThought ? slotOf(b.openingThought) : null) &&
      (a.prose ? slotOf(a.prose) : null) === (b.prose ? slotOf(b.prose) : null) &&
      a.streamingPresent === b.streamingPresent &&
      a.streamingVisible === b.streamingVisible &&
      a.streamingTool === b.streamingTool &&
      a.turn === b.turn &&
      a.sendAllowed === b.sendAllowed &&
      a.stopAllowed === b.stopAllowed &&
      a.isOpening === b.isOpening &&
      a.partialText === b.partialText,
  );
  const agentWorking = transcriptSlice.turn === "running";
  // Primitive subscriptions: they change on owner switches and taps, never
  // with stream frames, so they stay out of the transcript slice.
  const sendMode = useStoreValue(store, (s) => s.sendMode);
  const canQueue = useStoreValue(store, (s) => selectSessionCapability(s, s.sessionPath ?? "", "queue"));
  const canInterrupt = useStoreValue(store, (s) => selectSessionCapability(s, s.sessionPath ?? "", "interrupt"));
  const openGeneration = useStoreValue(store, (s) => s.openGeneration);
  const sessionSlice = useStoreSlice(
    store,
    (s) => {
      const summary = s.sessionPath
        ? (s.sessions.find((session) => session.path === s.sessionPath) ?? null)
        : null;
      return {
        sessionPath: s.sessionPath,
        // The controller keeps the open chat in the listing, however old it is.
        summary,
        // The page can start mid-turn even when we cannot page back yet.
        // Saying it was complete took the check row away for one frame on
        // return, moving the restored line by 44 px as the socket opened.
        hasEarlier: s.historyCursor !== null,
        // A saved copy shorter than the screen is shown as it is. Reading further back at once kept it hidden for
        // 800 ms, and held up the computer's answer, which says what is new.
        historyCursor: s.awaitsComputer && !s.staleHistory ? null : s.historyCursor,
        loadingEarlier: s.loadingEarlier,
        evictedBottomAfter: s.evictedBottomAfter,
        bottomDropped: s.evictedBottom > 0,
        staleHistory: s.staleHistory,
      };
    },
    (a, b) =>
      a.sessionPath === b.sessionPath &&
      a.summary === b.summary &&
      a.hasEarlier === b.hasEarlier &&
      a.historyCursor === b.historyCursor &&
      a.loadingEarlier === b.loadingEarlier &&
      a.evictedBottomAfter === b.evictedBottomAfter &&
      a.bottomDropped === b.bottomDropped &&
      a.staleHistory === b.staleHistory,
  );
  const chromeSlice = useStoreSlice(
    store,
    (s) => ({
      connection: s.connection,
      error: s.error,
    }),
    (a, b) =>
      a.connection === b.connection &&
      a.error === b.error,
  );
  const ownerKind = useStoreValue(store, (s) => selectSessionAuthority(s, s.sessionPath ?? "")?.owner.kind);
  return {
    ...transcriptSlice,
    ...sessionSlice,
    ...chromeSlice,
    controller,
    store,
    captureVisit,
    laptopOpenRequest,
    agentWorking,
    sendMode,
    canQueue,
    canInterrupt,
    openGeneration,
    ownerKind,
  };
}
