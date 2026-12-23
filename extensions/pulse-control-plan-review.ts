// omp's plan review, offered to the phone as a dialog of its own.
import type {
  ExtensionContext,
  PlanReviewChoice,
  PlanReviewOption,
  PlanReviewRequestedEvent,
} from "@oh-my-pi/pi-coding-agent";
import type { BridgeState, PendingDialog } from "./pulse-control-types.ts";
import { broadcastEvent } from "./pulse-control-stream.ts";
import {
  answerText,
  dialogGone,
  type DialogPlan,
  invalidAnswer,
  MAX_PENDING_DIALOGS,
  newDialogFrame,
  withdrawDialog,
} from "./pulse-control-dialogs.ts";

/** Leave room for the choices on a phone; longer drafts remain in the terminal. */
const MAX_PLAN_PREVIEW_CHARS = 4_000;

const PLAN_CHOICE_DESCRIPTIONS: Record<PlanReviewChoice, string> = {
  execute: "Start afresh with just the plan.",
  compact: "Summarise this conversation, then execute.",
  keep: "Execute with the current conversation in context.",
  refine: "Send feedback for the next planning turn.",
  save: "Save a copy without leaving plan review.",
};

export function pendingPlanReview(context: ExtensionContext): PlanReviewRequestedEvent | undefined {
  if (typeof context.getPendingPlanReview === "function" && typeof context.resolvePlanReview === "function") {
    return context.getPendingPlanReview();
  }
  return undefined;
}

export function withdrawPlanReview(state: BridgeState, reviewId: string): void {
  const pending = state.planReview;
  if (pending?.reviewId !== reviewId) return;
  state.planReview = undefined;
  withdrawDialog(state, pending.dialog);
}

function requirePlanReview(state: BridgeState, reviewId: string): PlanReviewRequestedEvent {
  const review = state.context && pendingPlanReview(state.context);
  if (review?.reviewId === reviewId) return review;
  withdrawPlanReview(state, reviewId);
  throw dialogGone();
}

function resolvePlanOnPhone(state: BridgeState, reviewId: string, choice: PlanReviewChoice, feedback?: string): void {
  // This synchronous owner call arbitrates the race. A local pick can already
  // have won even when its plan_review_resolved event has not reached us yet.
  const input = feedback === undefined ? undefined : { feedback };
  if (!state.context?.resolvePlanReview?.(reviewId, choice, input)) {
    requirePlanReview(state, reviewId);
    throw invalidAnswer("that choice is no longer available for this plan");
  }
  withdrawPlanReview(state, reviewId);
  // Saving consumes the phone's request, but leaves omp's review open.
  if (choice === "save" && state.context) {
    const pending = pendingPlanReview(state.context);
    if (pending?.reviewId === reviewId) offerPlanReview(state, pending);
  }
}

export function offerPlanReview(
  state: BridgeState,
  review: PlanReviewRequestedEvent,
  stage: "choice" | "feedback" = "choice",
  delivery: "live" | "hello" = "live",
): void {
  if (state.closed) return;
  const previous = state.planReview;
  const { reviewId } = review;
  const choices: PlanReviewOption[] = stage === "choice" ? review.options.filter((option: PlanReviewOption) => !option.disabled) : [];
  let request: DialogPlan["request"];
  if (stage === "choice") {
    if (choices.length === 0) {
      if (previous) withdrawPlanReview(state, previous.reviewId);
      return;
    }
    // The select wire has no body; the sheet renders the title with line breaks.
    const content = review.planContent.trim();
    const preview = content.length > MAX_PLAN_PREVIEW_CHARS
      ? `${content.slice(0, MAX_PLAN_PREVIEW_CHARS).trimEnd()}\n\n[Plan preview shortened]` : content;
    request = {
      method: "select",
      title: `Plan ready: ${review.title}${preview ? `\n\n${preview}` : ""}`,
      options: choices.map(({ label }) => label),
      optionDetails: choices.map(({ id }) => ({ description: PLAN_CHOICE_DESCRIPTIONS[id] })),
    };
  } else {
    request = { method: "input", title: `Feedback on ${review.title}`, placeholder: "What should change?" };
  }
  if (delivery === "hello" && previous?.reviewId === reviewId &&
    previous.dialog.frame.method === request.method && previous.dialog.frame.title === request.title &&
    previous.choices.length === choices.length &&
    previous.choices.every((choice, index) => choice.id === choices[index].id && choice.label === choices[index].label)) return;
  if (previous) withdrawPlanReview(state, previous.reviewId);
  if (state.dialogs.size >= MAX_PENDING_DIALOGS) return;
  const frame = newDialogFrame(state, request);
  if (!frame) return;
  const dialog: PendingDialog = {
    frame,
    settle(response) {
      if (response.cancelled === true) {
        withdrawPlanReview(state, reviewId);
        if (stage === "feedback") offerPlanReview(state, requirePlanReview(state, reviewId));
        return;
      }
      const value = answerText(response);
      if (stage === "feedback") {
        if (!value.trim()) throw invalidAnswer("enter feedback for the next planning turn");
        resolvePlanOnPhone(state, reviewId, "refine", value);
        return;
      }
      const choice = choices.find(({ label }) => label === value);
      if (!choice) throw invalidAnswer("pick one of the offered options");
      if (choice.id === "refine") {
        offerPlanReview(state, requirePlanReview(state, reviewId), "feedback");
      } else {
        // Let omp use its selected execution role; it also checks the choice
        // against that role if the terminal slider moved after this offer.
        resolvePlanOnPhone(state, reviewId, choice.id);
      }
    },
  };
  state.planReview = { reviewId, dialog, choices };
  state.dialogs.set(frame.id, dialog);
  if (delivery === "live") broadcastEvent(state, frame);
}
