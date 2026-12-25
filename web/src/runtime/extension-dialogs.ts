// Dialogs a phone-driven omp child raises mid-turn (`extension_ui_request`):
// hook and extension prompts, tool approvals, and the agent's `ask` tool.
//
// The daemon keeps the authoritative list and replays every still-pending
// request when a socket attaches, so this reducer only has to be idempotent:
// a request id seen again replaces itself, and an id the phone already
// answered (or omp cancelled) never comes back, even when a replay raced the
// answer. Pure, so a plain Node test can exercise it.

import { parseAskBlocks, parseAskSpans, type AskBlock, type AskSpan } from "./ask-content.ts";

/** omp's select-dialog presentation hints (RPC `select` frames). */
export interface SelectMetadata {
  /** First option to focus, not a selection. */
  initialIndex?: number;
  selectionMarker?: "radio" | "checkbox";
  checkedIndices?: number[];
  /** Options before this index toggle; later ones are actions (e.g. "Done selecting"). */
  markableCount?: number;
  helpText?: string;
}

/** Native select metadata, never inferred from option labels. */
export function selectMetadata(request: Record<string, unknown>, optionCount: number): SelectMetadata {
  const index = request.initialIndex;
  const focus = typeof index === "number" && Number.isSafeInteger(index) && index >= 0 && index < optionCount
    ? { initialIndex: index } : {};
  const marker = request.selectionMarker;
  if (marker !== "radio" && marker !== "checkbox") return focus;
  const count = request.markableCount === undefined ? optionCount : request.markableCount;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > optionCount) return focus;
  const checked = request.checkedIndices;
  if (checked !== undefined && (!Array.isArray(checked) || !checked.every(index => typeof index === "number" && Number.isSafeInteger(index) && index >= 0 && index < count))) return focus;
  return {
    ...focus,
    selectionMarker: marker,
    checkedIndices: Array.isArray(checked) ? [...new Set(checked as number[])] : [],
    markableCount: count,
    ...(typeof request.helpText === "string" ? { helpText: request.helpText } : {}),
  };
}

const LEADING_ICON_GLYPH = /^[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]\s*/u;

/**
 * Display-only: omp prefixes some labels with a theme icon (its "Done selecting"
 * action carries the Nerd Font checkmark U+F00C), which has no glyph in a phone
 * font and renders as tofu. The value sent back must stay the exact original
 * label, which omp matches against the options it offered.
 */
export function displayOptionLabel(label: string): string {
  const stripped = label.replace(LEADING_ICON_GLYPH, "");
  return stripped || label;
}
export type ExtensionDialogMethod = "select" | "confirm" | "input" | "editor" | "ask";

export interface ExtensionDialogOption {
  label: string;
  description?: string;
  preview?: string;
  /** `label` in the agent's own styles, when it has any. */
  title?: AskSpan[];
  /** What the choice says besides its label. */
  blocks?: AskBlock[];
  /** What the agent wrote between this choice and the one above it. */
  before?: AskBlock[];
  /** The group a long list files it under. */
  group?: string;
  /** Shown, and not to be picked. */
  disabled?: true;
}

/** A question and, in the agent's order, everything written around it. */
export interface ExtensionAskQuestion {
  id: string;
  question: string;
  /** `question` in the agent's own styles, when it has any. */
  title?: AskSpan[];
  header?: string;
  options: ExtensionDialogOption[];
  multi: boolean;
  /** Index into `options` the agent recommends. */
  recommended?: number;
  /** What leads up to the question. */
  before?: AskBlock[];
  /** Between the question and its choices. */
  blocks?: AskBlock[];
  /** Behind its choices. */
  after?: AskBlock[];
  /** Native form controls projected by the daemon; absent on older asks. */
  form?: {
    required: boolean;
    allowCustom: boolean;
    initialSelection?: readonly string[];
    initialText?: string;
    secret?: true;
    multiline?: true;
    /** A deck card: a quick yes or no, or neither. */
    card?: true;
    /** The agent expects a long list. */
    select?: true;
    /** The input type of a text box: number, date, email, … */
    kind?: string;
    placeholder?: string;
    min?: string;
    max?: string;
    minLength?: number;
    maxLength?: number;
  };
}

export interface ExtensionDialog {
  id: string;
  method: ExtensionDialogMethod;
  /** Heading for select/confirm/input/editor; empty for `ask`. */
  title: string;
  /** Confirm body. */
  message?: string;
  /** Select options, labels exactly as omp expects them back. */
  options?: ExtensionDialogOption[];
  /** Where a select opens, independent of its marked choices. */
  initialIndex?: number;
  placeholder?: string;
  /** `ctx.ui.input({ secret: true })` (omp 18.13.2): mask what is typed. */
  secret?: boolean;
  /** omp's native select presentation (see selectMetadata); never inferred from labels. */
  selectionMarker?: "radio" | "checkbox";
  /** Option indices currently ticked (checkbox selects). */
  checkedIndices?: number[];
  /** Options before this index toggle; later ones are actions such as "Done selecting". */
  markableCount?: number;
  prefill?: string;
  /** omp marks a select that asks for permission, not an answer (19.7.1). */
  approval?: true;
  /** The tool call a permission gates, and the eval or bash call it ran inside. */
  toolCallId?: string;
  parentToolCallId?: string;
  /** The plan file a plan approval asks about. */
  planFilePath?: string;
  questions?: ExtensionAskQuestion[];
  /** What the agent wrote after its last question. */
  after?: AskBlock[];
  /** Daemon transport evidence only; OMP does not acknowledge callback acceptance. */
  delivery?: "sending" | "handoff" | "uncertain";
  /** Local epoch ms after which omp gives up on the dialog; null when untimed. */
  expiresAt: number | null;
}

export interface ExtensionDialogState {
  /** Open dialogs, oldest first. */
  pending: readonly ExtensionDialog[];
  /** Ids answered here or cancelled by omp: never shown again. Bounded. */
  closed: readonly string[];
}

export const EMPTY_EXTENSION_DIALOGS: ExtensionDialogState = { pending: [], closed: [] };

/** How many closed ids are remembered: far more than can be in flight. */
const CLOSED_CAP = 64;

/** One reply body for `/api/panes/answer` (`response`): the field omp reads. */
export type ExtensionDialogResponse =
  | { confirmed: boolean }
  | { value: string }
  | { cancelled: true }
  | { answers: ExtensionAskAnswer[] };

export interface ExtensionAskAnswer {
  id: string;
  selectedOptions: string[];
  customInput?: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function blocksOf<Key extends "before" | "blocks" | "after">(raw: Record<string, unknown> | null, key: Key): { [K in Key]?: AskBlock[] } {
  const blocks = parseAskBlocks(raw?.[key]);
  return (blocks.length ? { [key]: blocks } : {}) as { [K in Key]?: AskBlock[] };
}

function parseOptions(raw: unknown, details?: unknown): ExtensionDialogOption[] {
  if (!Array.isArray(raw)) return [];
  const extra = Array.isArray(details) ? details : [];
  const out: ExtensionDialogOption[] = [];
  raw.forEach((entry, index) => {
    const obj = record(entry);
    const label = typeof entry === "string" ? entry : text(obj?.label);
    if (label === undefined) return;
    const detail = record(extra[index]);
    const description = text(obj?.description) ?? text(detail?.description);
    const preview = text(obj?.preview) ?? text(detail?.preview);
    const title = parseAskSpans(obj?.title);
    out.push({
      label,
      ...(description?.trim() ? { description: description.trim() } : {}),
      ...(preview ? { preview } : {}),
      ...(title.length ? { title } : {}),
      ...blocksOf(obj, "before"),
      ...blocksOf(obj, "blocks"),
      ...(text(obj?.group) ? { group: text(obj?.group) } : {}),
      ...(obj?.disabled === true ? { disabled: true as const } : {}),
    });
  });
  return out;
}

function parseFormQuestion(raw: unknown, options: readonly ExtensionDialogOption[], multi: boolean): ExtensionAskQuestion["form"] {
  const form = record(raw);
  if (!form) return undefined;
  const allowCustom = form.allowCustom === true;
  const secret = form.secret === true;
  const initialText = allowCustom && !secret && options.length === 0 ? text(form.initialText) : undefined;
  let initialSelection: string[] | undefined;
  if (Array.isArray(form.initialOptions)) {
    for (const index of form.initialOptions) {
      if (typeof index !== "number" || !Number.isInteger(index)) continue;
      const option = options[index];
      if (!option || initialSelection?.includes(option.label)) continue;
      (initialSelection ??= []).push(option.label);
      if (!multi) break;
    }
  }
  const hint = (key: "kind" | "placeholder" | "min" | "max") => (text(form[key])?.trim() ? { [key]: text(form[key]) } : {});
  const length = (key: "minLength" | "maxLength") => (typeof form[key] === "number" && Number.isSafeInteger(form[key]) ? { [key]: form[key] } : {});
  return {
    required: form.required === true,
    allowCustom,
    ...(form.card === true ? { card: true } : {}),
    ...(form.select === true ? { select: true } : {}),
    ...hint("kind"), ...hint("placeholder"), ...hint("min"), ...hint("max"),
    ...length("minLength"), ...length("maxLength"),
    ...(initialSelection ? { initialSelection } : {}),
    ...(initialText !== undefined ? { initialText } : {}),
    ...(secret ? { secret: true } : {}),
    ...(!secret && form.multiline === true ? { multiline: true } : {}),
  };
}

function parseQuestions(raw: unknown): ExtensionAskQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtensionAskQuestion[] = [];
  for (const entry of raw) {
    const obj = record(entry);
    const id = text(obj?.id);
    const question = text(obj?.question);
    if (!obj || id === undefined || question === undefined) return [];
    const options = parseOptions(obj.options);
    const recommended = typeof obj.recommended === "number" && Number.isInteger(obj.recommended)
      && obj.recommended >= 0 && obj.recommended < options.length ? obj.recommended : undefined;
    const header = text(obj.header)?.trim();
    const multi = obj.multi === true;
    const form = parseFormQuestion(obj.form, options, multi);
    const title = parseAskSpans(obj.title);
    out.push({
      id,
      question,
      ...(title.length ? { title } : {}),
      ...(header ? { header } : {}),
      options,
      multi,
      ...(recommended !== undefined ? { recommended } : {}),
      ...blocksOf(obj, "before"),
      ...blocksOf(obj, "blocks"),
      ...blocksOf(obj, "after"),
      ...(form ? { form } : {}),
    });
  }
  return out;
}

/** A question as the transcript shows it: `/api/ask/read` and `asked` of `/api/ask`. */
export interface AskContent {
  questions: ExtensionAskQuestion[];
  after?: AskBlock[];
}

export function parseAskContent(raw: unknown): AskContent | null {
  const obj = record(raw);
  // Questions of an older ask need no id to be read.
  const questions = parseQuestions(Array.isArray(obj?.questions)
    ? obj.questions.map((entry, index) => ({ id: `q${index}`, ...record(entry) })) : null);
  return questions.length ? { questions, ...blocksOf(obj, "after") } : null;
}

/**
 * The dialog a blocking request describes, or null for anything else
 * (fire-and-forget methods, `cancel`, malformed frames, or a request whose
 * time ran out before it reached the phone).
 */
export function parseExtensionDialog(raw: unknown, now: number): ExtensionDialog | null {
  const obj = record(raw);
  const id = text(obj?.id);
  const method = text(obj?.method);
  if (!obj || !id || !method) return null;
  const timeout = typeof obj.timeout === "number" && Number.isFinite(obj.timeout) ? obj.timeout : null;
  // A replay reports the time left; nothing left means omp is cancelling it.
  if (timeout !== null && timeout <= 0) return null;
  const delivery: ExtensionDialog["delivery"] = obj.pulseDelivery === "sending" || obj.pulseDelivery === "handoff" || obj.pulseDelivery === "uncertain" ? obj.pulseDelivery : undefined;
  const base = { id, title: text(obj.title)?.trim() ?? "", expiresAt: timeout === null ? null : now + timeout, ...(delivery ? { delivery } : {}) };
  switch (method) {
    case "select": {
      const options = parseOptions(obj.options, obj.optionDetails);
      if (!options.length) return null;
      const { initialIndex, selectionMarker, checkedIndices, markableCount } = selectMetadata(obj, options.length);
      return {
        ...base, method, options,
        ...(initialIndex !== undefined ? { initialIndex } : {}),
        ...(selectionMarker ? { selectionMarker, checkedIndices, markableCount } : {}),
        ...(obj.approval === true ? { approval: true as const } : {}),
        ...(text(obj.toolCallId) ? { toolCallId: text(obj.toolCallId) } : {}),
        ...(text(obj.parentToolCallId) ? { parentToolCallId: text(obj.parentToolCallId) } : {}),
        ...(text(obj.planFilePath) ? { planFilePath: text(obj.planFilePath) } : {}),
      };
    }
    case "confirm":
      return { ...base, method, message: text(obj.message)?.trim() || undefined };
    case "input":
      return { ...base, method, placeholder: text(obj.placeholder) || undefined, ...(obj.secret === true ? { secret: true } : {}) };
    case "editor":
      return { ...base, method, prefill: text(obj.prefill) ?? "" };
    case "ask": {
      const questions = parseQuestions(obj.questions);
      return questions.length ? { ...base, method, questions, ...blocksOf(obj, "after") } : null;
    }
    default:
      return null;
  }
}

function withClosed(closed: readonly string[], id: string): readonly string[] {
  if (closed.includes(id)) return closed;
  const next = [...closed, id];
  return next.length > CLOSED_CAP ? next.slice(next.length - CLOSED_CAP) : next;
}

/** Apply one `extension_ui_request` frame (live or replayed). */
export function reduceExtensionUiRequest(
  state: ExtensionDialogState,
  raw: unknown,
  now: number,
): ExtensionDialogState {
  const obj = record(raw);
  if (obj?.method === "cancel") {
    const target = text(obj.targetId);
    return target ? closeExtensionDialog(state, target) : state;
  }
  const dialog = parseExtensionDialog(raw, now);
  if (!dialog || state.closed.includes(dialog.id)) return state;
  const index = state.pending.findIndex((entry) => entry.id === dialog.id);
  if (index < 0) return { ...state, pending: [...state.pending, dialog] };
  const pending = state.pending.slice();
  pending[index] = dialog;
  return { ...state, pending };
}

/**
 * Replace the daemon's pending set, except ids changed while the read was in
 * flight. Keep surviving ids stable: the sheet's retained answers belong to
 * their question, not to a snapshot arrival. Only authoritative absence closes
 * a question; reconnect's temporary empty list does not.
 */
export function reduceExtensionDialogSnapshot(
  state: ExtensionDialogState,
  raw: unknown,
  now: number,
  before: ExtensionDialogState = state,
): ExtensionDialogState {
  const snapshot = record(raw);
  if (snapshot?.type !== "extension_dialog_snapshot" || !Array.isArray(snapshot.requests)) return state;
  const previous = new Map(before.pending.map((dialog) => [dialog.id, dialog]));
  const changed = state.pending.filter((dialog) => previous.get(dialog.id) !== dialog);
  const changedIds = new Set(changed.map((dialog) => dialog.id));
  let next: ExtensionDialogState = { pending: [], closed: state.closed };
  for (const request of snapshot.requests) next = reduceExtensionUiRequest(next, request, now);
  const present = new Set(next.pending.map((dialog) => dialog.id));
  for (const dialog of before.pending) {
    if (!present.has(dialog.id) && !changedIds.has(dialog.id)) next = closeExtensionDialog(next, dialog.id);
  }
  return {
    closed: next.closed,
    pending: [
      ...next.pending.map((dialog) => {
        const current = state.pending.find((entry) => entry.id === dialog.id);
        return changedIds.has(dialog.id) && current ? current : dialog;
      }),
      ...changed.filter((dialog) => !present.has(dialog.id)),
    ],
  };
}

/** Apply a daemon pipe-write acknowledgement without closing the question. */
export function markExtensionDialogDelivery(state: ExtensionDialogState, id: string, delivery: ExtensionDialog["delivery"]): ExtensionDialogState {
  if (!delivery || !state.pending.some((entry) => entry.id === id)) return state;
  return { ...state, pending: state.pending.map((entry) => entry.id === id ? { ...entry, delivery } : entry) };
}

/** OMP cancelled the request, its ask tool ended, or the turn ended. */
export function closeExtensionDialog(state: ExtensionDialogState, id: string): ExtensionDialogState {
  const pending = state.pending.filter((entry) => entry.id !== id);
  const closed = withClosed(state.closed, id);
  if (pending.length === state.pending.length && closed === state.closed) return state;
  return { pending, closed };
}

/**
 * Forget every open dialog (the turn ended, or the socket dropped and the
 * daemon will replay what is still open). Closed ids are kept so a stale
 * replay cannot resurrect an answered dialog.
 */
export function clearExtensionDialogs(state: ExtensionDialogState): ExtensionDialogState {
  return state.pending.length ? { ...state, pending: [] } : state;
}

/** Drop dialogs whose time ran out; omp has already answered them itself. */
export function expireExtensionDialogs(state: ExtensionDialogState, now: number): ExtensionDialogState {
  let next = state;
  for (const dialog of state.pending) {
    if (dialog.expiresAt !== null && dialog.expiresAt <= now) next = closeExtensionDialog(next, dialog.id);
  }
  return next;
}

/** What the phone picked for each question of an `ask`, keyed by question id. */
export interface AskDraft {
  selected: Readonly<Record<string, readonly string[]>>;
  custom: Readonly<Record<string, string>>;
}

const NO_ASK_SELECTION: readonly string[] = [];

export function askPickedOptions(question: ExtensionAskQuestion, draft: AskDraft): readonly string[] {
  if (Object.hasOwn(draft.selected, question.id)) return draft.selected[question.id]!;
  return question.form?.initialSelection ?? NO_ASK_SELECTION;
}

export function askCustomText(question: ExtensionAskQuestion, draft: AskDraft): string {
  if (question.form?.allowCustom === false) return "";
  if (Object.hasOwn(draft.custom, question.id)) return draft.custom[question.id]!;
  return question.form?.initialText ?? "";
}

/**
 * Pick one option: a single choice replaces the pick and clears typed text.
 * Tapping the picked one keeps it: the recommended answer comes picked, and a
 * tap to say "yes, that one" used to clear it. Only a deck card goes back to
 * undecided, which is an answer there.
 */
export function toggleAskOption(draft: AskDraft, question: ExtensionAskQuestion, label: string): AskDraft {
  const current = askPickedOptions(question, draft);
  if (!question.multi) {
    const nextSelected = question.form?.card && current.length === 1 && current[0] === label ? [] : [label];
    return { selected: { ...draft.selected, [question.id]: nextSelected }, custom: { ...draft.custom, [question.id]: "" } };
  }
  const next = current.includes(label) ? current.filter((entry) => entry !== label) : [...current, label];
  return { ...draft, selected: { ...draft.selected, [question.id]: next } };
}

/** Typed text: on a single-select question it replaces the picked option. */
export function setAskCustom(draft: AskDraft, question: ExtensionAskQuestion, value: string): AskDraft {
  const selected = !question.multi && value.trim() ? { ...draft.selected, [question.id]: [] } : draft.selected;
  return { selected, custom: { ...draft.custom, [question.id]: value } };
}

/**
 * Open "Other" on a question. Single-choice drops the pick Other replaces, so
 * nothing hidden can be sent; multi-select keeps its picks beside the text.
 */
export function askUseOther(draft: AskDraft, question: ExtensionAskQuestion): AskDraft {
  return question.multi ? draft : { ...draft, selected: { ...draft.selected, [question.id]: [] } };
}

function askSubmittedText(question: ExtensionAskQuestion, draft: AskDraft): string {
  const value = askCustomText(question, draft);
  // Form text controls keep what was entered; an Other choice (or an older
  // ask's custom answer) is still read as a choice label.
  return question.form && question.options.length === 0 ? value : value.trim();
}

function askOptionExists(question: ExtensionAskQuestion, label: string): boolean {
  return question.options.some((option) => option.label === label && !option.disabled);
}

function askSubmittedOptions(question: ExtensionAskQuestion, draft: AskDraft, custom: string): string[] {
  const selected: string[] = [];
  if (!question.multi && custom) return selected;
  for (const label of askPickedOptions(question, draft)) {
    if (!askOptionExists(question, label)) continue;
    selected.push(label);
    if (!question.multi) break;
  }
  return selected;
}

/** The picks and typed answer shown for review, without revealing a secret. */
export function askAnswerSummary(question: ExtensionAskQuestion, draft: AskDraft): string | null {
  const custom = askSubmittedText(question, draft);
  const parts = askSubmittedOptions(question, draft, custom);
  if (custom) parts.push(question.form?.secret ? "••••••" : custom);
  return parts.length ? parts.join(", ") : null;
}

/** True once an option is picked or text is typed. */
export function askQuestionAnswered(question: ExtensionAskQuestion, draft: AskDraft): boolean {
  return !!askCustomText(question, draft).trim() || askPickedOptions(question, draft).some((label) => askOptionExists(question, label));
}

/** Legacy asks require a single answer; projected controls declare their own rules. */
export function askQuestionNeedsAnswer(question: ExtensionAskQuestion, draft: AskDraft): boolean {
  return (question.form?.required ?? !question.multi) && !askQuestionAnswered(question, draft);
}

/** Every question that requires an answer has one. */
export function askDraftComplete(dialog: ExtensionDialog, draft: AskDraft): boolean {
  return (dialog.questions ?? []).every((question) => !askQuestionNeedsAnswer(question, draft));
}

/** The `answers` reply omp validates: every question, in order. */
export function askResponse(dialog: ExtensionDialog, draft: AskDraft): ExtensionDialogResponse {
  return {
    answers: (dialog.questions ?? []).map((question) => {
      const custom = askSubmittedText(question, draft);
      const selectedOptions = askSubmittedOptions(question, draft, custom);
      return custom ? { id: question.id, selectedOptions, customInput: custom } : { id: question.id, selectedOptions };
    }),
  };
}
