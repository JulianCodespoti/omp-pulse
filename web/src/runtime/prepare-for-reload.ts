import { flushAllDraftWrites } from "../app/composer/use-draft";
import { flushFileDraftWrites } from "./file-draft";
import { flushNewSessionDraftWrites } from "./new-session-draft";
import { flushDraftAttachmentWrites } from "./offline-queue";

/** A reload or conversation handoff must not abandon any in-memory draft owner. */
function flushEditors(): void {
  flushAllDraftWrites();
  flushFileDraftWrites();
  flushNewSessionDraftWrites();
}

export async function prepareForReload(): Promise<void> {
  flushEditors();
  await flushDraftAttachmentWrites();
  // Typing and recovered captions can arrive while a photo is being saved.
  flushEditors();
}
