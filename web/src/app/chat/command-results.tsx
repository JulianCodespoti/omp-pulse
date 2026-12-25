/** Commands that go to omp as words, and the sheet any command answers in: what it printed, the figures it read, or why it did not run. */
import { useCallback, useState } from "react";

import { deliveryForSend } from "../../domain/send-mode";
import { readPairingToken } from "../../platform/browser-storage";
import { deliveryFailed } from "../../runtime/receipt-outcome";
import { DaemonApi, isOwnershipError } from "../../runtime/rpc-client";
import type { OmpCommand } from "../commands/command-registry";
import type { CommandResult } from "../commands/CommandResultSheet";
import { recordPromptHistory } from "../composer/prompt-history-store";
import { showErrorToast, showToast } from "../Notices";
import { UNCERTAIN_SEND_TOAST } from "../send-copy";
import { LazyMount } from "../ui/LazyMount";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import type { ContextFigures } from "./context-figures";
import type { OpenChat } from "./open-chat";

// Dynamic on purpose: a static import would put the sheet in the chat's first load (scripts/deploy/verify-perf.mjs).
const LazyCommandResultSheet = lazy(async () => {
  const module = await import("../commands/CommandResultSheet");
  return { default: module.CommandResultSheet };
});

export type CommandResults = ReturnType<typeof useCommandResults>;

export function useCommandResults({ controller, sessionPath, captureVisit, agentWorking, sendMode, canQueue }: OpenChat, figures: ContextFigures) {
  const [commandResult, setCommandResult] = useState<CommandResult | null>(
    null,
  );
  // Never the raw daemon text: an ownership refusal carries a pid and a command line.
  const failCommand = useCallback((title: string, error: unknown) => {
    setCommandResult({ command: title, title, ok: false, message: humanizeDaemonError(error), recoveryError: error });
  }, []);
  // A slash command that prints (omp runs it locally) opens a sheet. It is NOT
  // sent as a chat message: through /api/prompt `/usage` was echoed into the
  // conversation as if the user had typed it, and its output went nowhere.
  const runPrintingCommand = useCallback(
    async (text: string): Promise<void> => {
      if (!sessionPath) return;
      const command = text.trim().split(/\s+/)[0] ?? text;
      const api = new DaemonApi(readPairingToken() ?? "");
      const current = captureVisit();
      try {
        const run = await api.runCommand(sessionPath, text.trim());
        if (!current()) return;
        if (run.output.trim()) setCommandResult({ command, title: command, ok: true, output: run.output });
        // Native background handlers acknowledge admission before printing a
        // result. Their late output is retained in this session's feedback.
        else showToast(run.agentInvoked ? "Sent to the agent" : `${command} started. Results appear in this conversation.`);
      } catch (e) {
        if (!current()) return;
        // The breakdown only prints in the daemon's own agent. A desktop
        // owner still answers get_state over its bridge: the total, at least.
        if (command === "/context" && isOwnershipError(e)) {
          try {
            const data = await api.rpc(sessionPath, "get_state", {});
            if (!current()) return;
            setCommandResult({ command, title: "Context", ok: true, data, provenance: "live" });
            return;
          } catch {
            // Fall through to the original refusal, which says why.
          }
        }
        if (!current()) return;
        failCommand(command, e);
      }
    },
    [sessionPath, captureVisit, failCommand],
  );
  // No source gate: the RPC prompt path runs skills AND builtin slash
  // commands (rpc-mode tries tryRunRpcSkillCommand, then
  // executeAcpBuiltinSlashCommand). Refusing non-skills here bounced a
  // pile of working builtins to "Runs in the desktop TUI".
  const runCommandText = useCallback(async (source: OmpCommand["source"], text: string): Promise<void> => {
    // A builtin prints into a sheet; only a skill is a message to the agent.
    if (source === "builtin") {
      await runPrintingCommand(text);
      return;
    }
    try {
      // A picked skill is a message like a typed one: it honours Steer |
      // Queue mid-turn (without a delivery the daemon steered, so Queue
      // was ignored) and joins Up-recall once accepted.
      const receipt = await controller.sendPrompt(
        text,
        [],
        sessionPath,
        () => recordPromptHistory(text),
        deliveryForSend(agentWorking, sendMode, canQueue),
      );
      if (receipt?.state === "uncertain")
        showToast(UNCERTAIN_SEND_TOAST, "warn");
      else if (receipt && deliveryFailed(receipt))
        showErrorToast(receipt.error);
    } catch (e) {
      showErrorToast(e);
    }
  }, [controller, sessionPath, agentWorking, sendMode, canQueue, runPrintingCommand]);
  // Closing or replacing the sheet must prevent an older answer from patching a newer Usage visit.
  const patch = useCallback((asked: object | undefined, more: Partial<CommandResult>): void =>
    setCommandResult((previous) => (previous && previous.asked === asked ? { ...previous, ...more } : previous)), []);
  const askLimits = useCallback((asked: object | undefined): void => {
    patch(asked, { limits: "loading" });
    new DaemonApi(readPairingToken() ?? "").planLimits().then(
      (plans) => patch(asked, { limits: { plans } }),
      (e: unknown) => patch(asked, { limits: { error: humanizeDaemonError(e), recoveryError: e } }),
    );
  }, [patch]);
  // /usage opens at the tap, with the cost and the context that the phone knows. It used to wait for the counts, which only an
  // agent can say: 12 s for one tap in four, while the agent started. They and the plan limits, which belong to the accounts and
  // not to this chat, fill in under it.
  const showUsage = useCallback((known: unknown, counts: () => Promise<Pick<CommandResult, "data" | "provenance">>): void => {
    const asked = {};
    setCommandResult({ command: "/usage", title: "Usage", ok: true, data: known, asked, counts: "loading" });
    askLimits(asked);
    counts().then(
      (found) => patch(asked, { ...found, counts: undefined }),
      (e: unknown) => patch(asked, { counts: { error: humanizeDaemonError(e) } }),
    );
  }, [askLimits, patch]);
  const sheet = (
    <LazyMount open={commandResult !== null} onClose={() => setCommandResult(null)}>
      <LazyCommandResultSheet
        result={commandResult}
        contextFallback={commandResult?.command === "/usage" && figures.percent != null ? {
          percent: figures.percent,
          used: figures.tokens,
          window: figures.window,
        } : undefined}
        onOpenChange={(v) => {
          if (!v) setCommandResult(null);
        }}
        // Only Usage has provider limits to re-ask; its pending state replaces the failed one.
        onRetryLimits={commandResult?.command === "/usage" ? () => askLimits(commandResult.asked) : undefined}
      />
    </LazyMount>
  );
  return { shown: commandResult !== null, setCommandResult, failCommand, runPrintingCommand, runCommandText, showUsage, sheet };
}
