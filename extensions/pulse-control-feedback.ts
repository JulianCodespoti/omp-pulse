// What other extensions show in the terminal (notices, statuses, widgets, the draft), mirrored to the phone.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { BridgeState, FeedbackFrame } from "./pulse-control-types.ts";
import { currentSessionPath } from "./pulse-control-session.ts";
import { broadcastEvent } from "./pulse-control-stream.ts";

const MAX_FEEDBACK_ENTRIES = 64;
const MAX_FEEDBACK_NOTICES = 32;
const MAX_FEEDBACK_BYTES = 256 * 1024;
const MAX_FEEDBACK_FRAME_BYTES = 64 * 1024;
const FEEDBACK_NOTICE_TTL_MS = 5 * 60 * 1000;

function internalFeedbackText(value: unknown): boolean {
  return typeof value === "string" &&
    (value.startsWith("omp-pulse:") || value.startsWith("omp-pulse-out:"));
}

function removeFeedback(state: BridgeState, key: string): void {
  const previous = state.feedback.get(key);
  if (!previous) return;
  state.feedbackBytes -= previous.bytes;
  state.feedback.delete(key);
}

export function feedbackRequests(state: BridgeState): FeedbackFrame[] {
  const now = Date.now();
  for (const [key, entry] of state.feedback) {
    if (entry.notice && now - entry.received >= FEEDBACK_NOTICE_TTL_MS) {
      removeFeedback(state, key);
    }
  }
  return [...state.feedback.values()].map((entry) => entry.frame);
}

function publishFeedback(
  state: BridgeState,
  method: string,
  fields: Record<string, unknown>,
): void {
  const context = state.context;
  if (state.closed || !context || currentSessionPath(context) !== state.feedbackSessionPath) return;
  if (["statusKey", "widgetKey", "message"].some((key) => internalFeedbackText(fields[key]))) return;
  const frame: FeedbackFrame = {
    type: "extension_ui_request",
    id: `pulse-ui:${state.feedbackInstance}:${++state.feedbackSequence}`,
    method,
    ...fields,
  };
  const notice = method === "notify";
  const key = method === "setStatus" ? `status:${fields.statusKey}` :
    method === "setWidget" ? `widget:${fields.widgetKey}` :
      notice ? `notice:${frame.id}` : "editor";
  feedbackRequests(state);
  removeFeedback(state, key);
  const present = method === "setStatus" ? typeof fields.statusText === "string" :
    method === "setWidget" ? Array.isArray(fields.widgetLines) : true;
  const bytes = Buffer.byteLength(JSON.stringify(frame));
  if (present && bytes <= MAX_FEEDBACK_FRAME_BYTES) {
    if (notice) {
      const notices = [...state.feedback].filter(([, entry]) => entry.notice);
      if (notices.length >= MAX_FEEDBACK_NOTICES) removeFeedback(state, notices[0][0]);
    }
    while (state.feedback.size >= MAX_FEEDBACK_ENTRIES || state.feedbackBytes + bytes > MAX_FEEDBACK_BYTES) {
      const oldest = state.feedback.keys().next().value;
      if (oldest === undefined) break;
      removeFeedback(state, oldest);
    }
    state.feedback.set(key, { frame, bytes, received: Date.now(), notice });
    state.feedbackBytes += bytes;
  }
  broadcastEvent(state, frame);
}

/**
 * Wrap the runner's shared UI: omp can give individual extension handlers a
 * facade, so patching one handler's UI misses notices from other extensions.
 * Mutate only real methods, call the terminal implementation first, and restore
 * our wrappers on shutdown/object replacement. Never synthesize unsupported UI.
 */
export function mirrorFeedbackUI(state: BridgeState, ui: ExtensionContext["ui"]): void {
  if (state.feedbackUI === ui) return;
  if (state.feedbackUI !== undefined) {
    state.feedback.clear();
    state.feedbackBytes = 0;
    broadcastEvent(state, { type: "extension_ui_snapshot", requests: [] });
  }
  state.restoreFeedbackUI?.();
  state.feedbackUI = ui;
  if (!ui) return;
  const restores: Array<() => void> = [];
  const forward = (method: string, fields: Record<string, unknown>) => {
    if (state.feedbackUI !== ui) return;
    // Mirroring must never change the result/exception of a terminal UI call.
    try { publishFeedback(state, method, fields); } catch { /* terminal already handled it */ }
  };
  if (typeof ui.notify === "function") {
    const original = ui.notify;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forward("notify", { message: args[0], notifyType: args[1] });
      return result;
    };
    ui.notify = wrapped;
    restores.push(() => { if (ui.notify === wrapped) ui.notify = original; });
  }
  if (typeof ui.setStatus === "function") {
    const original = ui.setStatus;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forward("setStatus", { statusKey: args[0], statusText: args[1] });
      return result;
    };
    ui.setStatus = wrapped;
    restores.push(() => { if (ui.setStatus === wrapped) ui.setStatus = original; });
  }
  // An extension can hand the phone its own lines (`mirrorLines`) when what it
  // draws in the terminal is not what Pulse should show, e.g. a JSON payload
  // Pulse renders as a card while the terminal gets a two-line strip.
  const forwardWidget = (widgetKey: unknown, content: unknown, options: unknown) => {
    const { mirrorLines: mirror, placement: widgetPlacement } =
      (options ?? {}) as { mirrorLines?: unknown; placement?: unknown };
    const textual = (value: unknown): value is string[] => Array.isArray(value) && value.every((line) => typeof line === "string");
    if (textual(mirror)) forward("setWidget", { widgetKey, widgetLines: [...mirror], widgetPlacement });
    else if (content === undefined || textual(content)) {
      // Like RPC mode, custom component factories remain terminal-only.
      forward("setWidget", { widgetKey, widgetLines: content === undefined ? undefined : [...content], widgetPlacement });
    } else {
      // A terminal component replaces any previously mirrored text widget.
      forward("setWidget", { widgetKey });
    }
  };
  if (typeof ui.setWidget === "function") {
    const original = ui.setWidget;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forwardWidget(args[0], args[1], args[2]);
      return result;
    };
    ui.setWidget = wrapped;
    restores.push(() => { if (ui.setWidget === wrapped) ui.setWidget = original; });
  }
  // omp gives each extension a facade whose setWidget calls this host method
  // with the extension's path first, so the wrapper above never sees it. Not in
  // the public UI type. Keys are per owner in omp and stay as the phone knew them.
  const owned = ui as unknown as { setOwnedWidget?: (owner: string, key: string, content: unknown, options?: unknown) => void };
  if (typeof owned.setOwnedWidget === "function") {
    const original = owned.setOwnedWidget;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forwardWidget(args[1], args[2], args[3]);
      return result;
    };
    owned.setOwnedWidget = wrapped;
    restores.push(() => { if (owned.setOwnedWidget === wrapped) owned.setOwnedWidget = original; });
  }
  if (typeof ui.setEditorText === "function") {
    const original = ui.setEditorText;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forward("set_editor_text", { text: args[0] });
      return result;
    };
    ui.setEditorText = wrapped;
    restores.push(() => { if (ui.setEditorText === wrapped) ui.setEditorText = original; });
  }
  if (typeof ui.pasteToEditor === "function" && typeof ui.getEditorText === "function") {
    const original = ui.pasteToEditor;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      // Paste inserts at the terminal cursor; mirror the actual resulting draft.
      try { forward("set_editor_text", { text: ui.getEditorText() }); } catch { /* terminal is authoritative */ }
      return result;
    };
    ui.pasteToEditor = wrapped;
    restores.push(() => { if (ui.pasteToEditor === wrapped) ui.pasteToEditor = original; });
  }
  state.restoreFeedbackUI = () => {
    for (const restore of restores) restore();
    state.feedbackUI = undefined;
    state.restoreFeedbackUI = undefined;
  };
}
