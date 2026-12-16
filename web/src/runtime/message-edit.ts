import type { UiMessage } from "@/domain/messages";
import { loadMessageImages } from "./message-images";
import { prepareForReload } from "./prepare-for-reload";
import { fetchWithDeadline } from "./request";
import { DaemonApi, sendPromptDurably } from "@/runtime/rpc-client";

/** One editor lifetime. The branch RPC copies the selected entry's ancestors,
 * excluding the entry itself. A delayed outbox send must never run against the
 * source's current head, even if another client has moved it since selection. */
export class MessageEdit {
  private branchPath: string | null = null;

  constructor(
    private readonly sessionPath: string,
    private readonly message: UiMessage,
    private readonly token: string,
  ) {}

  /** Recover photos before creating anything. Retain a successful branch across
   * pre-save failures; after onSaved the outbox alone owns any retry. */
  async send(text: string, current: () => boolean, onSaved: (path: string) => void): Promise<void> {
    const { message, sessionPath, token } = this;
    const entryId = message.sourceEntryId;
    if (!sessionPath || message.role !== "user" || !entryId?.trim()) {
      throw new Error("Couldn’t identify this message. Reopen the conversation and try again.");
    }
    await prepareForReload();
    if (!current()) return;
    const images = await loadMessageImages(message, path => fetchWithDeadline(path, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }));
    if (!current()) return;
    if (!this.branchPath) {
      const branch = await new DaemonApi(token).branch(sessionPath, entryId);
      if (!current()) return;
      if (branch.cancelled) throw new Error("Branch cancelled. Your edit hasn’t been sent.");
      if (!branch.sessionPath?.trim() || branch.sessionPath === sessionPath) {
        throw new Error("Couldn’t confirm the new branch. Your edit hasn’t been sent.");
      }
      this.branchPath = branch.sessionPath;
    }
    const destination = this.branchPath;
    await sendPromptDurably(destination, text, images, { token, onSaved: () => onSaved(destination) });
  }
}
