/** Where a message of the composer goes: to the agent, or to the job its slash command names. A plugin's prompt takes the same way. */
import { useEffect, useMemo, useRef } from "react";

import { pluginPromptRefusal, routeComposerText } from "../../domain/composer-route";
import { deliveryForSend, type PromptDelivery } from "../../domain/send-mode";
import { pluginHost } from "../../runtime/plugin-host";
import { startCall } from "../call/start-call";
import type { BeforeSave } from "../../runtime/offline-queue";
import type { OmpCommand } from "../commands/command-registry";
import { openWorkspace } from "../nav/panels";
import { showErrorToast, showToast } from "../Notices";
import { setOpenChatSender } from "../plugins/open-chat";
import { toPluginSession } from "../plugins/session-info";
import { requestTerminalRun } from "../tools/workspace-host";
import type { useCompactAction } from "./compact-action";
import type { DirectorRoom } from "./director-room";
import type { OpenChat } from "./open-chat";
import type { PlanMode } from "./plan-mode";
import type { SideSheets } from "./side-sheets";

export function useComposerSend(
  { controller, sessionPath, summary, captureVisit, agentWorking, sendMode, canQueue }: OpenChat,
  commands: OmpCommand[],
  { open: openCompact, run: runCompaction }: ReturnType<typeof useCompactAction>,
  { set: setPlanMode, toggle: togglePlanMode }: PlanMode,
  { setBtwSeed, setGoalSeed }: SideSheets,
  /** Null for any chat but Director's. */
  sendToDirector: DirectorRoom["sendToDirector"] | null,
  runPrintingCommand: (text: string) => Promise<void>,
  handlePaletteRun: (cmd: OmpCommand) => Promise<void>,
) {
  // The composer's Send path for this conversation. Extracted so a plugin's
  // prompt takes the same route (slash-command routing, receipts, outbox).
  const sendFromComposer = async (
    text: string,
    images: { data: string; mimeType: string }[],
    target: string | null,
    onSaved: () => Promise<boolean> | void,
    delivery?: PromptDelivery,
    agentReference?: boolean,
    beforeSave?: BeforeSave,
    after?: string,
    fromPlugin = false,
  ): Promise<void> => {
    const route = routeComposerText(text, commands, images.length > 0, agentReference);
    // A slash command with local side effects cannot be checked by the
    // outbox. Leave the text in the editor, not in a live command handler.
    if (after !== undefined && (route.kind !== "prompt" || /^\/plan(?:\s|$)/i.test(text.trim()))) throw new Error("This command needs a live chat. Check the latest reply, then clear and retype the command.");
    const pluginRefusal = fromPlugin ? pluginPromptRefusal(text, { kind: "open", commands }) : null;
    if (pluginRefusal !== null) throw new Error(pluginRefusal);
    if (route.kind === "compact-picker") {
      void onSaved();
      openCompact();
      return;
    }
    if (route.kind === "compact") {
      if (!runCompaction(route.choice, onSaved)) throw new Error("Wait for the current turn or compaction to finish.");
      return;
    }
    if (route.kind === "invalid-compaction") throw new Error(route.message);
    if (route.kind === "invalid-side-question") throw new Error(route.message);
    if (route.kind === "side-question") {
      void onSaved();
      setBtwSeed({ question: route.question });
      return;
    }
    if (route.kind === "invalid-goal" || route.kind === "invalid-call" || route.kind === "terminal-only") throw new Error(route.message);
    if (route.kind === "call") {
      // A refusal keeps the draft and says why above it.
      const problem = startCall(target ?? sessionPath);
      if (problem) throw new Error(problem);
      void onSaved();
      return;
    }
    if (route.kind === "goal-op") {
      if (route.op !== "show") {
        await controller.runGoal(route.op);
        showToast(route.op === "pause" ? "Goal paused" : route.op === "resume" ? "Goal resumed" : "Goal dropped");
      } else setGoalSeed({ objective: "" });
      void onSaved();
      return;
    }
    if (route.kind === "goal") {
      void onSaved();
      setGoalSeed({ objective: route.objective });
      return;
    }
    if (!agentReference && /^\/plan(?:\s|$)/i.test(text.trim()) && images.length === 0) {
      const task = text.trim().replace(/^\/plan\b\s*/i, "");
      const arg = task.toLowerCase();
      if (arg === "" || arg === "on" || arg === "off") {
        void onSaved();
        void togglePlanMode(arg === "" ? undefined : arg === "on");
        return;
      }
      // `/plan <task>`, as in omp: plan mode first, then the task as a message.
      // A refusal keeps the draft; never let the task run with write access.
      if (target && target !== sessionPath) throw new Error("The chat changed. Send the plan again.");
      const visit = captureVisit();
      if (!(await setPlanMode(true)).enabled) throw new Error("Plan mode didn’t turn on, so the task wasn’t sent.");
      if (!visit()) throw new Error("The chat changed before the plan was sent.");
      await controller.sendPrompt(task, [], sessionPath, onSaved, delivery, beforeSave);
      return;
    }
    if (route.kind === "native") {
      const native = commands.find((c) => c.native && c.name === route.name);
      void onSaved();
      if (native) void handlePaletteRun(native);
      return;
    }
    if (route.kind === "command") {
      void onSaved();
      void runPrintingCommand(text);
      return;
    }
    if (route.kind === "shell") {
      const shellPath = target ?? sessionPath;
      if (!shellPath) return;
      const current = captureVisit();
      await import("../tools");
      if (!current()) throw new Error("The chat changed before the command started.");
      const accepted = requestTerminalRun({
        id: Date.now(), sessionPath: shellPath, command: route.command,
        excludeFromContext: route.excludeFromContext, isCurrent: current,
      });
      openWorkspace("terminal");
      try { await accepted; }
      catch (error) {
        if (current()) showErrorToast(error);
        throw error;
      }
      await onSaved();
      return;
    }
    if (sendToDirector) {
      await sendToDirector(text, images, target, onSaved, delivery, beforeSave, after);
      return;
    }
    await controller.sendPrompt(
      text,
      images,
      target ?? sessionPath,
      onSaved,
      delivery,
      beforeSave,
      after,
    );
  };
  const pluginSend = useRef({ send: sendFromComposer, delivery: undefined as PromptDelivery | undefined });
  pluginSend.current = { send: sendFromComposer, delivery: deliveryForSend(agentWorking, sendMode, canQueue) };
  useEffect(() => {
    if (!sessionPath) return;
    return setOpenChatSender(sessionPath, (text) => pluginSend.current.send(text, [], sessionPath, async () => true, pluginSend.current.delivery, false, undefined, undefined, true));
  }, [sessionPath]);
  const pluginSessionJson = useMemo(() => (summary ? JSON.stringify(toPluginSession(summary)) : null), [summary]);
  useEffect(() => {
    pluginHost.setOpenSession(pluginSessionJson ? JSON.parse(pluginSessionJson) : null);
  }, [pluginSessionJson]);
  useEffect(() => () => pluginHost.setOpenSession(null), []);
  return sendFromComposer;
}
