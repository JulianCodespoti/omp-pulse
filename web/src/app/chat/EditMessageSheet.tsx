"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { UiMessage } from "@/domain/messages";
import { readPairingToken } from "@/platform/browser-storage";
import { MessageEdit } from "@/runtime/message-edit";
import { isOwnershipError } from "@/runtime/rpc-client";
import { showBanner, showToast } from "../Notices";
import { commitComposition } from "../composer/composition";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { BottomSheet } from "../ui/Sheet";

type EditMessageSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  message: UiMessage;
  sessionPath: string;
  onBranched?: (sessionPath: string) => void;
};

/** Edits never borrow the composer's text, attachments or command routing. */
export function EditMessageSheet({ open, onOpenChange, message, sessionPath, onBranched }: EditMessageSheetProps) {
  const [text, setText] = useState(message.text);
  const [phase, setPhase] = useState<"ready" | "sending" | "saved">("ready");
  const busy = phase !== "ready";
  const pending = useRef(false);
  const composing = useRef(false);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const owner = useRef<MessageEdit | null>(null);
  const token = readPairingToken() ?? "";
  useLayoutEffect(() => {
    owner.current = open ? new MessageEdit(sessionPath, message, token) : null;
    pending.current = false;
    composing.current = false;
    setPhase("ready");
    if (open) setText(message.text);
    return () => { owner.current = null; };
  }, [open, sessionPath, message, token]);

  const close = () => {
    // Back or the header Close can race a photo read in the same event loop.
    owner.current = null;
    onOpenChange(false);
  };
  const imageCount = Math.max(message.parts.filter(part => part.kind === "image").length, message.localAttachmentCount ?? 0);
  const trimmed = text.trim();
  const canSend = Boolean(open && !busy && sessionPath && message.sourceEntryId?.trim() && (trimmed || imageCount));
  const handleSend = async () => {
    const edit = owner.current;
    const current = () => owner.current === edit && (readPairingToken() ?? "") === token;
    if (!edit || !canSend || pending.current || !current()) return;
    if (composing.current && input.current) {
      commitComposition(input.current);
      composing.current = false;
    }
    pending.current = true;
    setPhase("sending");
    try {
      await edit.send(trimmed, current, destination => {
        if (!current()) return;
        setPhase("saved");
        setText("");
        close();
        if (onBranched) onBranched(destination);
        else window.location.hash = `#s=${encodeURIComponent(destination)}`;
      });
    } catch (error) {
      if (!current()) return;
      if (isOwnershipError(error)) showBanner(humanizeDaemonError(error), "warn");
      else showToast(humanizeDaemonError(error), "error");
    } finally {
      if (current()) {
        pending.current = false;
        setPhase("ready");
      }
    }
  };

  return (
    <BottomSheet
      open={open}
      onOpenChange={next => { if (!next) close(); }}
      title="Edit message"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" data-testid="edit-message-cancel" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" data-testid="edit-message-send" onClick={() => void handleSend()} disabled={!canSend}>
            {phase === "sending" ? "Sending…" : "Send"}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <p id="edit-message-help" className="text-meta text-muted-foreground">
          Send from this point in a new branch. Later messages stay in the original chat.
        </p>
        {imageCount > 0 ? <p className="text-meta text-muted-foreground">{imageCount} {imageCount === 1 ? "photo" : "photos"} included</p> : null}
        <Textarea
          ref={input}
          data-testid="edit-message-input"
          aria-label="Edited message"
          aria-describedby="edit-message-help"
          value={text}
          readOnly={busy}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onChange={e => { if (!pending.current) setText(e.target.value); }}
          placeholder="Edit your message…"
          className="min-h-30 max-h-[32dvh] resize-none rounded-lg border-0 bg-surface-2 px-4 py-3 text-body shadow-none focus-visible:ring-2 focus-visible:ring-ring/40"
          autoFocus
        />
      </div>
    </BottomSheet>
  );
}
