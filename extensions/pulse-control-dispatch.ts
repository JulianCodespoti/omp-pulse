// Which handler answers a request, and what has to hold before it runs.
import type { BridgeState } from "./pulse-control-types.ts";
import { BridgeError, type ControlReply, type ControlRequest, jsonResponse } from "./pulse-control-request.ts";
import { assertBoundSession, assertIdle } from "./pulse-control-session.ts";
import { answerDialog } from "./pulse-control-dialogs.ts";
import { agentCommand, agentRoster, cancelSubagent, steerSubagent } from "./pulse-control-agents.ts";
import {
  queryModelPicker,
  readModelMentionChoices,
  readThinkingLevels,
  setFastMode,
  setModel,
  setModelSpeed,
  setSlowMode,
  setThinkingLevel,
} from "./pulse-control-models.ts";
import { readCommands, readPromptConfig, runConversationSlash } from "./pulse-control-commands.ts";
import { abortSession, compactSession, promptSession, resumeSession } from "./pulse-control-prompt.ts";
import {
  abortAndDeliverQueue,
  abortAndRestoreQueue,
  promoteQueuedMessage,
  removeQueuedMessage,
} from "./pulse-control-queue.ts";
import { askSideQuestion, cancelSideQuestion, readSideQuestions, runGoal, runPlanMode } from "./pulse-control-modes.ts";
import {
  abortBranchSummary,
  abortRetry,
  commitTodos,
  conversationControls,
  setAutoCompaction,
  setAutoRetry,
  setCacheWarming,
  setFollowUpMode,
  setInterruptMode,
  setSteeringMode,
} from "./pulse-control-settings.ts";
import {
  abortBash,
  clearContext,
  closeIfIdle,
  executeBash,
  exportHtml,
  goToTreeEntry,
  labelTreeEntry,
  readLastAssistantText,
  readMessages,
  readSessionStats,
  readState,
  setSessionName,
} from "./pulse-control-conversation.ts";

/**
 * Answer one request. INVARIANT: a request above `assertIdle` can run while the
 * agent is mid-turn, and one below it is refused then, so moving a case across
 * it changes what a phone can do during a turn.
 */
export async function dispatch(
  state: BridgeState,
  request: ControlRequest,
): Promise<ControlReply> {
  if (state.closed) {
    throw new BridgeError("desktop control bridge is shutting down", {
      status: 503,
      code: "shutting_down",
    });
  }
  const context = assertBoundSession(state, request.sessionPath);

  switch (request.method) {
    case "answer_dialog":
      return answerDialog(state, request.params);
    // A subagent runs while the main turn does: talking to it cannot wait for idle.
    case "agent_command":
      return agentCommand(state, request.params);
    case "steer_subagent":
      return steerSubagent(state, request);
    case "cancel_subagent":
      return cancelSubagent(state, request);
    case "get_subagents":
      return jsonResponse({ ok: true, data: { subagents: agentRoster(state) } });
    case "set_subagent_subscription":
      return jsonResponse({ ok: true, data: {} });
    case "get_state":
      return readState(state, request);
    case "get_available_commands":
      return readCommands(state, request);
    case "get_prompt_config":
      return readPromptConfig(state, request);
    case "get_model_mention_choices":
      return readModelMentionChoices(state);
    case "get_model_picker":
      return queryModelPicker(state, request);
    case "get_session_stats":
      return readSessionStats(state);
    case "get_available_thinking_levels":
      return readThinkingLevels(state);
    case "get_last_assistant_text":
      return readLastAssistantText(state);
    case "get_messages":
    case "get_messages_page":
      return readMessages(state, request);
    case "btw":
      return askSideQuestion(state, request);
    case "btw_cancel":
      return cancelSideQuestion(state, request);
    case "get_btw_history":
      return readSideQuestions(state);
    case "goal":
      return runGoal(state, request);
    case "plan_mode":
      return runPlanMode(state, context, request.params);
    case "export_html":
      return exportHtml(state, request);
    case "get_session_controls":
    case "set_cost_caps":
      return conversationControls(state, request);
    case "session_command":
      return runConversationSlash(state, request);
    case "set_auto_compaction":
      return setAutoCompaction(state, request);
    case "set_auto_retry":
      return setAutoRetry(state, request);
    case "abort_retry":
      return abortRetry(state);
    case "abort_branch_summary":
      return abortBranchSummary(state);
    case "set_steering_mode":
      return setSteeringMode(state, request);
    case "set_follow_up_mode":
      return setFollowUpMode(state, request);
    case "set_interrupt_mode":
      return setInterruptMode(state, request);
    case "set_fast_mode":
      return setFastMode(state, request);
    case "set_slow_mode":
      return setSlowMode(state, request);
    case "set_cache_warming":
      return setCacheWarming(state, request);

    // Prompts and aborts are the reason a phone exists: they must work while
    // the agent is mid-turn, so they sit above the settings idle gate.
    case "prompt":
      return promptSession(state, context, request.params);
    case "abort":
      return abortSession(state, context);
    case "resume":
      return resumeSession(state, request.sessionPath);
    case "abort_and_deliver_queue":
      return abortAndDeliverQueue(state);
    case "abort_and_restore_queue":
      return abortAndRestoreQueue(state, request);
    case "remove_queued_message":
      return removeQueuedMessage(state, request);
    case "promote_queued_message":
      return promoteQueuedMessage(state, request);
    case "set_session_name":
      return setSessionName(state, request);
    case "close_if_idle":
      return closeIfIdle(state, context, request);
    case "execute_bash":
      return executeBash(state, request);
    case "abort_bash":
      return abortBash(state);
    case "tree_label":
      return labelTreeEntry(context, request);
    case "set_todos":
      return commitTodos(state, context, request.params);
  }

  assertIdle(state, context);

  switch (request.method) {
    case "clear_context":
      return clearContext(state);
    case "tree_goto":
      return goToTreeEntry(state, context, request);
    case "compact":
      return compactSession(state, context, request.params);
    case "set_model_speed":
      return setModelSpeed(state, request);
    case "set_thinking_level":
      return setThinkingLevel(state, context, request);
    case "set_model":
      return setModel(state, context, request);
  }
}
