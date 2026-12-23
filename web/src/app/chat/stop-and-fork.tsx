/** Forking the open chat: at once when it is idle, and after asking when a turn has to be stopped for it. */
import { useCallback, useRef, useState, type RefObject } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import { DaemonApi } from "../../runtime/rpc-client";
import { showToast } from "../Notices";
import { ConfirmSheet } from "../ui/Sheet";
import type { CommandResults } from "./command-results";
import type { OpenChat } from "./open-chat";
import type { RunControls } from "./run-controls";
import type { TurnStop } from "./turn-stop";

export type StopAndFork = ReturnType<typeof useStopAndFork>;

/** @param navigationRequest counts what leads to another chat, so that only the last one asked for opens (shared with `/branch`) */
export function useStopAndFork(
  { controller, sessionPath, agentWorking, stopAllowed, sendAllowed, captureVisit }: OpenChat,
  { runOwner, runVisit, runBusy }: RunControls,
  { stopping, setStopping, stoppedByUser }: TurnStop,
  hasExtensionDialog: boolean,
  { setCommandResult, failCommand }: CommandResults,
  navigationRequest: RefObject<number>,
) {
  const [forkConfirm, setForkConfirm] = useState<{ visit: typeof runVisit; current: () => boolean } | null>(null);
  const forkRequest = useRef<{ path: string } | null>(null);
  const canStopAndFork = (runOwner === "child" || runOwner === "bridge") && agentWorking && stopAllowed && sendAllowed &&
    !hasExtensionDialog && !stopping && !runBusy;
  const requestStopAndFork = useCallback(() => {
    if (canStopAndFork) setForkConfirm({ visit: runVisit, current: captureVisit() });
  }, [runVisit, canStopAndFork, captureVisit]);
  const forkConversation = useCallback(async (mode: "idle" | "stop", commandTitle: string) => {
    if (!sessionPath || forkRequest.current?.path === sessionPath) return;
    const operation = { path: sessionPath };
    forkRequest.current = operation;
    const visit = captureVisit();
    const nonce = ++navigationRequest.current;
    const current = () => visit() && nonce === navigationRequest.current;
    const token = readPairingToken();
    if (mode === "stop") {
      stoppedByUser.current = true;
      setStopping(true);
    }
    try {
      const result = await new DaemonApi(token).fork(sessionPath, mode);
      if (!result.cancelled && readPairingToken() === token) void controller.loadSessions();
      if (!current()) return;
      if (result.cancelled) {
        setCommandResult({ command: commandTitle, title: commandTitle, ok: false, message: "Fork cancelled" });
        return;
      }
      setCommandResult({ command: commandTitle, title: "Forked", ok: true, data: result, message: `Opened ${result.sessionPath}` });
      showToast("Forked, opening the copy");
      void controller.openSession(result.sessionPath);
    } catch (error) {
      if (!current()) return;
      if (mode === "stop") stoppedByUser.current = false;
      failCommand(commandTitle, error);
    } finally {
      if (forkRequest.current === operation) forkRequest.current = null;
      if (mode === "stop" && current()) setStopping(false);
    }
  }, [sessionPath, captureVisit, controller, navigationRequest, setCommandResult, failCommand, setStopping, stoppedByUser]);
  const sheet = (
    <ConfirmSheet
      open={forkConfirm?.visit === runVisit && forkConfirm.current()}
      onOpenChange={(open) => { if (!open) setForkConfirm(null); }}
      title="Stop and fork?"
      description="This stops the current response and opens a copy of the conversation."
      confirmLabel="Stop and fork"
      tone="primary"
      confirmTestId="stop-and-fork-confirm"
      onConfirm={() => {
        const confirm = forkConfirm;
        setForkConfirm(null);
        if (confirm?.visit === runVisit && confirm.current()) void forkConversation("stop", "/fork");
      }}
    />
  );
  return { canStopAndFork, requestStopAndFork, forkConversation, sheet };
}
