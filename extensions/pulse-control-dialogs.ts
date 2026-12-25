// omp's blocking dialogs, raced between the terminal and the phone.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  type BridgeState,
  DIALOG_OPTIONS_INDEX,
  type DialogFunction,
  type DialogMethod,
  type DialogUI,
  type FeedbackFrame,
  type PendingDialog,
} from "./pulse-control-types.ts";
import { BridgeError, type ControlReply, isRecord, jsonResponse } from "./pulse-control-request.ts";
import { ownerHost } from "./pulse-control-session.ts";
import { broadcastEvent } from "./pulse-control-stream.ts";

const DIALOG_METHODS: readonly DialogMethod[] = ["select", "confirm", "input", "editor", "askDialog", "formDialog", "declinableFormDialog", "approve"];
/** A dialog larger than this stays terminal-only rather than ride every hello. */
const MAX_DIALOG_FRAME_BYTES = 256 * 1024;
/** omp shows one dialog at a time and queues the rest; more than this is a runaway. */
export const MAX_PENDING_DIALOGS = 64;

/** How one terminal dialog is put to a phone, and what a phone's reply means to it. */
export interface DialogPlan {
  /** The request in the shape `omp --mode rpc-ui` gives the same dialog. */
  request: Record<string, unknown> & { method: string };
  /** The terminal method's result for a phone's answer; throws when it does not fit. */
  answered(response: Record<string, unknown>): unknown;
  /** The terminal method's result when the phone dismisses the dialog. */
  cancelled: unknown;
}

export function invalidAnswer(message: string): BridgeError {
  return new BridgeError(message, { status: 400, code: "invalid_answer" });
}

export function dialogGone(): BridgeError {
  return new BridgeError("that question is no longer waiting", { status: 409, code: "dialog_gone" });
}

export function answerText(response: Record<string, unknown>): string {
  if (typeof response.value !== "string") throw invalidAnswer("this question takes a text answer");
  return response.value;
}

function selectPlan(title: unknown, items: unknown, given: unknown): DialogPlan | undefined {
  if (typeof title !== "string" || !Array.isArray(items) || items.length === 0) return undefined;
  const labels: string[] = [];
  const details: Array<{ description?: string }> = [];
  for (const item of items) {
    const label = typeof item === "string" ? item : isRecord(item) && typeof item.label === "string" ? item.label : undefined;
    if (label === undefined) return undefined;
    labels.push(label);
    details.push(isRecord(item) && typeof item.description === "string" ? { description: item.description } : {});
  }
  const described = details.some((detail) => detail.description !== undefined);
  const { selectionMarker, checkedIndices, markableCount, initialIndex, approval, toolCallId, parentToolCallId } = isRecord(given) ? given : {};
  return {
    request: {
      method: "select", title, options: labels, ...(described ? { optionDetails: details } : {}),
      ...(selectionMarker === "radio" || selectionMarker === "checkbox" ? { selectionMarker } : {}),
      ...(Array.isArray(checkedIndices) && checkedIndices.every(Number.isSafeInteger) ? { checkedIndices: [...checkedIndices] } : {}),
      ...(Number.isSafeInteger(markableCount) ? { markableCount } : {}),
      ...(Number.isSafeInteger(initialIndex) ? { initialIndex } : {}),
      // As omp's own RPC host forwards them (rpc-mode.ts requestRpcDialog).
      ...(approval === true ? { approval } : {}),
      ...(typeof toolCallId === "string" ? { toolCallId } : {}),
      ...(typeof parentToolCallId === "string" ? { parentToolCallId } : {}),
    },
    answered: (response) => {
      const value = answerText(response);
      if (!labels.includes(value)) throw invalidAnswer("pick one of the offered options");
      return value;
    },
    cancelled: undefined,
  };
}

/** `ask` as one request carrying every question; answers are checked the way omp's RPC host checks them. */
function askPlan(questions: unknown): DialogPlan | undefined {
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  const asked: Array<{ id: string; question: string; labels: string[]; multi: boolean }> = [];
  for (const question of questions) {
    if (!isRecord(question) || typeof question.id !== "string" || typeof question.question !== "string" ||
      !Array.isArray(question.options)) return undefined;
    const labels: string[] = [];
    for (const option of question.options) {
      if (!isRecord(option) || typeof option.label !== "string") return undefined;
      labels.push(option.label);
    }
    asked.push({ id: question.id, question: question.question, labels, multi: question.multi === true });
  }
  return {
    request: { method: "ask", questions },
    answered: (response) => {
      const answers = response.answers;
      if (!Array.isArray(answers) || answers.length !== asked.length) {
        throw invalidAnswer(`answer all ${asked.length} questions, in order`);
      }
      return {
        kind: "submit",
        results: asked.map((question, index) => {
          const answer: unknown = answers[index];
          if (!isRecord(answer) || answer.id !== question.id || !Array.isArray(answer.selectedOptions)) {
            throw invalidAnswer("an answer does not match its question");
          }
          const selected = answer.selectedOptions.filter(
            (label): label is string => typeof label === "string" && question.labels.includes(label),
          );
          if (selected.length !== answer.selectedOptions.length) {
            throw invalidAnswer("an answer selects an option that was not offered");
          }
          if (answer.customInput !== undefined && typeof answer.customInput !== "string") {
            throw invalidAnswer("a custom answer must be text");
          }
          const custom = typeof answer.customInput === "string" ? answer.customInput.trim() : "";
          if (!question.multi && (selected.length > 1 || (selected.length > 0 && custom !== ""))) {
            throw invalidAnswer("a single-choice question takes one answer");
          }
          return {
            id: question.id,
            question: question.question,
            options: question.labels,
            multi: question.multi,
            selectedOptions: selected,
            customInput: custom === "" ? undefined : custom,
          };
        }),
      };
    },
    cancelled: undefined,
  };
}

/**
 * A tool approval as the select omp itself offers a host without an approval
 * dialog (its `approvalChoiceLabels`), the narrowest permission first: this
 * call only, the session answer when offered, each grant for this session,
 * each grant across sessions, and Deny.
 */
function approvePlan(prompt: unknown): DialogPlan | undefined {
  if (!isRecord(prompt) || typeof prompt.full !== "string") return undefined;
  const session = typeof prompt.session === "string" && prompt.session ? prompt.session : undefined;
  const grants: Array<{ label: string; alwaysLabel: string; scope: unknown }> = [];
  if (prompt.grants !== undefined) {
    if (!Array.isArray(prompt.grants)) return undefined;
    for (const grant of prompt.grants) {
      if (!isRecord(grant) || typeof grant.label !== "string" || typeof grant.alwaysLabel !== "string") return undefined;
      grants.push({ label: grant.label, alwaysLabel: grant.alwaysLabel, scope: grant.scope });
    }
  }
  const once = grants.length ? "Approve Once" : "Approve";
  const labels = [
    once,
    ...(session ? [session] : []),
    ...grants.map((grant) => grant.label),
    ...grants.map((grant) => grant.alwaysLabel),
    "Deny",
  ];
  return {
    request: { method: "select", title: prompt.full, options: labels, approval: true },
    answered: (response) => {
      const choice = answerText(response);
      if (choice === once) return "once";
      if (session !== undefined && choice === session) return "session";
      for (const grant of grants) {
        if (choice === grant.label) return { grant: grant.scope, always: false };
        if (choice === grant.alwaysLabel) return { grant: grant.scope, always: true };
      }
      if (choice === "Deny") return "deny";
      throw invalidAnswer("pick one of the offered options");
    },
    // Dismissing an approval denies it, as Escape does in the terminal.
    cancelled: "deny",
  };
}

/**
 * omp before 18.11.3 takes only `true` from `approve` and denies on anything
 * else, so allowing a tool on the phone refused it.
 */
function approvalForHost(state: BridgeState, answer: unknown): unknown {
  const [major = 0, minor = 0, patch = 0] = (ownerHost(state)?.VERSION ?? "").split(".").map(Number);
  return major === 18 && (minor < 11 || (minor === 11 && patch < 3)) ? answer !== "deny" : answer;
}

function planDialog(method: DialogMethod, args: unknown[]): DialogPlan | undefined {
  const title = args[0];
  switch (method) {
    case "select":
      return selectPlan(title, args[1], args[2]);
    case "confirm":
      if (typeof title !== "string") return undefined;
      return {
        request: { method: "confirm", title, ...(typeof args[1] === "string" ? { message: args[1] } : {}) },
        answered: (response) => {
          if (typeof response.confirmed !== "boolean") throw invalidAnswer("this question takes yes or no");
          return response.confirmed;
        },
        cancelled: false,
      };
    case "input":
      if (typeof title !== "string") return undefined;
      return {
        request: {
          method: "input", title, ...(typeof args[1] === "string" ? { placeholder: args[1] } : {}),
          ...(isRecord(args[2]) && typeof args[2].secret === "boolean" ? { secret: args[2].secret } : {}),
        },
        answered: answerText,
        cancelled: undefined,
      };
    case "editor":
      if (typeof title !== "string") return undefined;
      return {
        request: { method: "editor", title, ...(typeof args[1] === "string" ? { prefill: args[1] } : {}) },
        answered: answerText,
        cancelled: undefined,
      };
    case "askDialog":
      return askPlan(title);
    case "formDialog":
    // An MCP server's questions (omp 19.4.1+) come through here and not
    // `formDialog`, so a phone never saw them and the server waited.
    case "declinableFormDialog":
      // omp 18.18.6+ raises `ask` as an HTML form. The daemon reads the form
      // and turns a phone's answers into its field values.
      if (typeof title !== "string" || title.length === 0) return undefined;
      return {
        request: { method: "form", html: title },
        answered: (response) => {
          if (!isRecord(response.data)) throw invalidAnswer("a form answer carries its field values");
          return { data: response.data };
        },
        // Dismissing on the phone is not an answer, so never omp's "decline".
        cancelled: method === "declinableFormDialog" ? "cancel" : undefined,
      };
    case "approve":
      return approvePlan(title);
  }
}

function nextDialogId(state: BridgeState): string {
  return `pulse-dialog:${state.feedbackInstance}:${++state.dialogSequence}`;
}

export function newDialogFrame(state: BridgeState, request: DialogPlan["request"]): FeedbackFrame | undefined {
  const frame = { type: "extension_ui_request" as const, id: nextDialogId(state), ...request };
  return Buffer.byteLength(JSON.stringify(frame), "utf8") <= MAX_DIALOG_FRAME_BYTES ? frame : undefined;
}

export function withdrawDialog(state: BridgeState, dialog: PendingDialog): void {
  // Every hello re-keys a live dialog, so use its current id.
  const id = dialog.frame.id;
  if (state.dialogs.get(id) !== dialog) return;
  state.dialogs.delete(id);
  broadcastEvent(state, { type: "extension_ui_request", id: `${id}:end`, method: "cancel", targetId: id });
}

/**
 * Re-key private wire IDs for a new hello. The daemon can recognise a dialog
 * that stayed open through a brief disconnect by its original id.
 */
export function reofferDialogs(state: BridgeState): FeedbackFrame[] {
  const open = [...state.dialogs.values()];
  const now = Date.now();
  state.dialogs.clear();
  return open.map((dialog) => {
    dialog.frame = {
      ...dialog.frame,
      dialogKey: dialog.frame.dialogKey ?? dialog.frame.id,
      id: nextDialogId(state),
      ...(dialog.expiresAt !== undefined ? { timeout: Math.max(0, dialog.expiresAt - now) } : {}),
    };
    state.dialogs.set(dialog.frame.id, dialog);
    return dialog.frame;
  });
}

/**
 * Show a dialog in the terminal as omp asked, and offer it to the phone too.
 * Whoever answers first wins: a phone's answer dismisses the terminal dialog
 * through the dialog's own abort signal, and a terminal answer withdraws the
 * phone's copy. Mirroring must never change what the terminal shows or
 * returns on its own: a dialog that cannot be put to a phone, or one raised
 * after shutdown, runs exactly as omp called it.
 */
function raceDialog(
  state: BridgeState,
  ui: DialogUI,
  method: DialogMethod,
  original: DialogFunction,
  args: unknown[],
): unknown {
  const plan = state.closed || state.dialogs.size >= MAX_PENDING_DIALOGS ? undefined : planDialog(method, args);
  if (!plan) return original.apply(ui, args);
  const optionsIndex = DIALOG_OPTIONS_INDEX[method];
  const given = isRecord(args[optionsIndex]) ? args[optionsIndex] : {};
  const timeout = typeof given.timeout === "number" && Number.isFinite(given.timeout) && given.timeout > 0
    ? given.timeout : undefined;
  const expiresAt = timeout === undefined ? undefined : Date.now() + timeout;
  const frame = newDialogFrame(state, { ...plan.request, ...(timeout !== undefined ? { timeout } : {}) });
  if (!frame) return original.apply(ui, args);

  const outer = given.signal instanceof AbortSignal ? given.signal : undefined;
  const dismiss = new AbortController();
  const shownWith = [...args];
  while (shownWith.length <= optionsIndex) shownWith.push(undefined);
  shownWith[optionsIndex] = {
    ...given,
    signal: outer ? AbortSignal.any([outer, dismiss.signal]) : dismiss.signal,
  };
  // A synchronous throw from the terminal is omp's to see; nothing is registered yet.
  const terminal = Promise.resolve(original.apply(ui, shownWith));

  const phone = Promise.withResolvers<unknown>();
  const dialog: PendingDialog = {
    frame,
    expiresAt,
    settle: (response) => {
      const value = response.cancelled === true ? plan.cancelled : plan.answered(response);
      withdrawDialog(state, dialog);
      phone.resolve(method === "approve" ? approvalForHost(state, value) : value);
    },
  };
  state.dialogs.set(frame.id, dialog);
  broadcastEvent(state, frame);
  return Promise.race([
    terminal.then((value) => ({ value, byPhone: false })),
    phone.promise.then((value) => ({ value, byPhone: true })),
  ]).then(
    (winner) => {
      withdrawDialog(state, dialog);
      if (winner.byPhone) {
        // The dismissed terminal dialog still settles; a late rejection must
        // not surface as unhandled in the user's omp.
        terminal.catch(() => undefined);
        dismiss.abort();
      }
      return winner.value;
    },
    (error: unknown) => {
      withdrawDialog(state, dialog);
      throw error;
    },
  );
}

/**
 * Interpose on the UI object omp's tools and every extension's dialogs go
 * through. OMP 18.18 gives each extension a facade (`context.ui`) over the
 * runner's shared object, and the `ask` tool and tool approvals call that
 * shared object directly: wrapping only the facade would see this
 * extension's own dialogs, and wrapping both made every dialog call itself
 * without end. So exactly one object is wrapped, the shared one when omp
 * exposes it, and its methods are put back on shutdown or replacement.
 */
export function mirrorDialogs(state: BridgeState, sharedUI: ExtensionContext["ui"]): void {
  // Every method is feature-detected below; the object is omp's own.
  const ui = isRecord(sharedUI) ? (sharedUI as DialogUI) : undefined;
  if (state.dialogUI === ui) return;
  state.restoreDialogUI?.();
  state.dialogUI = ui;
  if (!ui) return;
  const restores: Array<() => void> = [];
  for (const method of DIALOG_METHODS) {
    const original = ui[method];
    if (typeof original !== "function") continue;
    const wrapped: DialogFunction = (...args) => raceDialog(state, ui, method, original, args);
    ui[method] = wrapped;
    restores.push(() => { if (ui[method] === wrapped) ui[method] = original; });
  }
  state.restoreDialogUI = () => {
    for (const restore of restores) restore();
    state.dialogUI = undefined;
    state.restoreDialogUI = undefined;
  };
}

/** A phone's answer to a dialog the terminal is showing. */
export function answerDialog(state: BridgeState, params: Record<string, unknown>): ControlReply {
  const response = params.response;
  if (!isRecord(response) || typeof response.id !== "string") {
    throw new BridgeError("response must name the dialog it answers", { code: "invalid_request" });
  }
  const dialog = state.dialogs.get(response.id);
  if (!dialog) {
    throw dialogGone();
  }
  dialog.settle(response);
  return jsonResponse({ ok: true, data: { answered: true } });
}
