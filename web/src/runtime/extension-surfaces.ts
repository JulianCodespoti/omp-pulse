import { isJsonObject, parseSessionAuthority, type OmpEventFrame, type OmpHistoryPage } from "../domain/protocol";
import type { DaemonRequests } from "./daemon-requests";
import type { DurableSends } from "./durable-sends";
import {
  closeExtensionDialog, markExtensionDialogDelivery, reduceExtensionDialogSnapshot, reduceExtensionUiRequest,
  type ExtensionDialogResponse,
} from "./extension-dialogs";
import {
  consumeExtensionDraft, prepareExtensionDraft, readExtensionDraft, recoverExtensionNotices, reduceExtensionFeedback,
} from "./extension-feedback";
import { getOfflineQueueNamespace } from "./offline-queue";
import type { OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";

export interface ExtensionSurfacesOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  http: DaemonRequests;
  sends: Pick<DurableSends, "namespace">;
}

/**
 * What omp's extensions show in the open chat: the questions they ask, their
 * notices, and the text they prepare for the composer.
 *
 * It comes live, and once more with a catch-up read. The counters tell whether
 * something newer was heard while that read was on its way (`beginRead`).
 */
export class ExtensionSurfaces {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly http: DaemonRequests;
  private readonly sends: Pick<DurableSends, "namespace">;
  /** Live feedback can advance without changing the session authority revision. */
  private feedbackIngressSequence = 0;
  private feedbackResetSequence = 0;
  /** A terminal boundary also closes questions this client never saw. */
  private dialogLifecycleSequence = 0;

  constructor({ store, chat, http, sends }: ExtensionSurfacesOptions) {
    this.store = store;
    this.chat = chat;
    this.http = http;
    this.sends = sends;
  }

  /** A chat is opened: the text prepared for it that nobody has used yet is there again. */
  restoreDraft(path: string): void {
    this.store.getState().setExtensionFeedback((state) => ({ ...state, editorDraft: readExtensionDraft(this.sends.namespace, path) }));
  }

  /** Nobody waits for an answer any more, including to questions this client never saw. */
  closeDialogs(): void {
    ++this.dialogLifecycleSequence;
    this.store.getState().setExtensionDialogs(state =>
      state.pending.reduce((next, dialog) => closeExtensionDialog(next, dialog.id), state));
  }

  receive(event: OmpEventFrame["event"], path: string): void {
    switch (event.type) {
      // Feedback is presentation only; blocking dialogs keep their separate state.
      case "extension_error":
      case "command_output":
        ++this.feedbackIngressSequence;
        this.store.getState().setExtensionFeedback((state) => reduceExtensionFeedback(state, event, this.sends.namespace, path));
        return;
      case "session_binding_retired":
        ++this.feedbackIngressSequence;
        ++this.feedbackResetSequence;
        this.store.getState().setExtensionFeedback((state) => reduceExtensionFeedback(state, { type: "extension_ui_snapshot", requests: [] }, this.sends.namespace, path));
        return;
      case "extension_ui_snapshot":
        ++this.feedbackIngressSequence;
        ++this.feedbackResetSequence;
        this.store.getState().setExtensionFeedback((state) => reduceExtensionFeedback(state, event, this.sends.namespace, path));
        return;
      case "extension_ui_response_ack": {
        const id = event.id;
        const phase = event.phase;
        if (typeof id === "string" && (phase === "handoff" || phase === "uncertain"))
          this.store.getState().setExtensionDialogs((state) => markExtensionDialogDelivery(state, id, phase));
        return;
      }
      case "extension_ui_request":
        ++this.feedbackIngressSequence;
        this.store.getState().setExtensionFeedback((state) => reduceExtensionFeedback(state, event, this.sends.namespace, path));
        this.store.getState().setExtensionDialogs((state) => reduceExtensionUiRequest(state, event, Date.now()));
        return;
    }
  }

  /**
   * Note what is shown as a catch-up read leaves. The function returned takes
   * what its page says of notices and questions, as far as nothing newer was
   * heard meanwhile.
   */
  beginRead(sessionPath: string): (page: OmpHistoryPage) => void {
    const feedbackSequence = this.feedbackIngressSequence;
    const feedbackReset = this.feedbackResetSequence;
    const feedbackBefore = this.store.getState().extensionFeedback;
    const dialogsBefore = this.store.getState().extensionDialogs;
    const dialogLifecycle = this.dialogLifecycleSequence;
    const authorityBefore = this.store.getState().sessionAuthorities[sessionPath];
    const draftBefore = feedbackBefore.editorDraft;
    return (page) => {
      const authority = parseSessionAuthority(page.sessionState);
      const current = this.store.getState().sessionAuthorities[sessionPath];
      const feedback = page.extensionFeedback;
      if (feedback && authority && current
        && authority.daemonInstanceId === current.daemonInstanceId
        && authority.bindingEpoch === current.bindingEpoch
        && feedbackReset === this.feedbackResetSequence
        && (!authorityBefore || authority.daemonInstanceId !== authorityBefore.daemonInstanceId
          || authority.bindingEpoch !== authorityBefore.bindingEpoch
          || authority.revision >= authorityBefore.revision)
        && !this.store.getState().authRejected) {
        this.store.getState().setExtensionFeedback((state) => {
          // A live question/status or authority update must not suppress an
          // unrelated missed failure. Only stable notices can cross that race;
          // mutable surfaces still require the complete freshness fence.
          if (authority.revision < current.revision || feedbackSequence !== this.feedbackIngressSequence)
            return recoverExtensionNotices(state, feedback, feedbackBefore, this.sends.namespace, sessionPath);
          // A local preparation/consumption made while HTTP was in flight is
          // newer than its replay. Keep it without retaining stale surfaces.
          const snapshot = state.editorDraft === draftBefore ? feedback : {
            ...feedback,
            requests: Array.isArray(feedback.requests)
              ? feedback.requests.filter((request) => !isJsonObject(request) || request.method !== "set_editor_text")
              : undefined,
          };
          return reduceExtensionFeedback(state, snapshot, this.sends.namespace, sessionPath);
        });
      }
      const dialogs = page.extensionDialogs;
      if (isJsonObject(dialogs) && authority && current
        && authority.owner.kind === "child" && current.owner.kind === "child"
        && authority.daemonInstanceId === current.daemonInstanceId
        && authority.bindingEpoch === current.bindingEpoch
        && dialogLifecycle === this.dialogLifecycleSequence
        && (!authorityBefore || authority.daemonInstanceId !== authorityBefore.daemonInstanceId
          || authority.bindingEpoch !== authorityBefore.bindingEpoch
          || authority.revision >= authorityBefore.revision)
        && !this.store.getState().authRejected) {
        this.store.getState().setExtensionDialogs((state) =>
          reduceExtensionDialogSnapshot(state, dialogs, Date.now(), dialogsBefore));
      }
    };
  }

  /** Prepare text for explicit review without replacing the user's composer. */
  prepareEditorDraft(path: string, text: string): boolean {
    if (this.chat.path !== path || this.store.getState().authRejected
      || this.sends.namespace !== getOfflineQueueNamespace()) return false;
    const draft = prepareExtensionDraft(this.sends.namespace, path, text);
    this.store.getState().setExtensionFeedback((state) => ({ ...state, editorDraft: draft }));
    return true;
  }

  consumeEditorDraft(path: string, id: string): void {
    if (this.chat.path !== path || this.store.getState().authRejected
      || this.sends.namespace !== getOfflineQueueNamespace()) return;
    consumeExtensionDraft(this.sends.namespace, path, id);
    this.store.getState().setExtensionFeedback((state) =>
      state.editorDraft?.id === id ? { ...state, editorDraft: null } : state);
  }

  /**
   * HTTP success proves a child pipe handoff, not callback acceptance. Fence
   * completion by generation as well as path: switch-away/back can reuse ids.
   */
  async answerExtensionDialog(id: string, response: ExtensionDialogResponse, expectedSession = this.chat.path): Promise<void> {
    const sessionPath = this.chat.path;
    const generation = this.chat.generation;
    if (!sessionPath || sessionPath !== expectedSession) throw new Error("That question belongs to another session.");
    const close = (): void => {
      if (this.chat.isCurrent(generation, sessionPath))
        this.store.getState().setExtensionDialogs((state) => closeExtensionDialog(state, id));
    };
    try {
      await this.http.request("/api/panes/answer", {
        method: "POST",
        body: JSON.stringify({ sessionPath, requestId: id, response }),
      });
      if (this.chat.isCurrent(generation, sessionPath))
        this.store.getState().setExtensionDialogs((state) => markExtensionDialogDelivery(state, id, "handoff"));
    } catch (error) {
      if (error instanceof Error && error.message === "that question is no longer waiting") close();
      throw error;
    }
  }
}
