/** What extensions report, and everything else that is kept in the chat's Activity. */
import { memo, useMemo } from "react";

import type { UiMessage } from "../../domain/messages";
import {
  dismissAllExtensionNotices,
  dismissExtensionNotice,
  dismissExtensionStatus,
  dismissExtensionWidget,
  expireExtensionNotices,
} from "../../runtime/extension-feedback";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { ChatInboxStrip } from "../inbox/ChatInboxStrip";
import { FloatingNeedsYouCard } from "../inbox/FloatingNeedsYouCard";
import { useStoreValue } from "../store-hooks";
import { CompactPill, type useCompaction, type useCompactOffer } from "./CompactPill";
import { ExtensionFeedback, ExtensionMenuItem, OutdatedExtension, type ExtensionReader } from "./ExtensionFeedback";
import { NotificationNudge } from "./NotificationNudge";
import type { OpenChat } from "./open-chat";

// Keep noisy hooks off ChatScreen's render path. The second subscriber
// (the item count) only exists while the + menu is mounted.
export const ChatFeedback = memo(function ChatFeedback({ store, messages, reader, menu, quiet, activity }: {
  store: OmpStoreApi;
  messages: readonly UiMessage[];
  reader: { current: ExtensionReader | null };
  menu?: boolean;
  quiet?: boolean;
  activity?: React.ReactNode;
}) {
  const feedback = useStoreValue(store, (state) => state.extensionFeedback);
  const visible = useMemo(() => {
    // An extension can both notify and write a custom transcript entry. In
    // that case the entry owns the message and the floating notice is a copy.
    if (!feedback.notices.length) return feedback;
    const written = new Set<string>();
    for (const message of messages) if (message.customType !== undefined) written.add(message.text.trim());
    const notices = feedback.notices.filter(notice => !written.has(notice.message.trim()));
    return notices.length === feedback.notices.length ? feedback : { ...feedback, notices };
  }, [messages, feedback]);
  if (menu) return <ExtensionMenuItem feedback={visible} onOpen={() => reader.current?.open()} />;
  return (
    <ExtensionFeedback
      reader={reader}
      quiet={quiet}
      activity={activity}
      feedback={visible}
      onDismissNotice={(id) => store.getState().setExtensionFeedback((s) => dismissExtensionNotice(s, id))}
      onDismissAllNotices={() => store.getState().setExtensionFeedback(dismissAllExtensionNotices)}
      onDismissStatus={(key) => store.getState().setExtensionFeedback((s) => dismissExtensionStatus(s, key))}
      onDismissWidget={(key) => store.getState().setExtensionFeedback((s) => dismissExtensionWidget(s, key))}
      onExpireInfoNotices={() => store.getState().setExtensionFeedback((s) => expireExtensionNotices(s))}
    />
  );
});

/** The chat's Activity, on the composer or above a reply to a subagent. `quiet`: something else has the attention slot. */
export function ChatActivity({ chat: { controller, store, sessionPath, summary, messages }, reader, quiet, compaction, compactOffer, openCompact, answerChat }: {
  chat: OpenChat;
  answerChat: (sessionPath: string) => void;
  reader: { current: ExtensionReader | null };
  quiet: boolean;
  compaction: ReturnType<typeof useCompaction>;
  compactOffer: ReturnType<typeof useCompactOffer>;
  openCompact: () => void;
}) {
  return (
    <ChatFeedback key={`updates:${sessionPath}`} store={store} messages={messages} reader={reader}
      quiet={quiet}
      activity={<>
        {summary?.linkOutdated ? <OutdatedExtension /> : null}
        <ChatInboxStrip controller={controller} sessionPath={sessionPath} atLatest={false} />
        <FloatingNeedsYouCard controller={controller} sessionPath={sessionPath} onAnswer={(path) => { reader.current?.close(); answerChat(path); }} />
        {compactOffer || compaction.phase ? (
          // A bare row above the composer; in here a card like the others.
          <div className="rounded-xl bg-card px-3 py-1">
            <CompactPill phase={compaction.phase} offer={compactOffer}
              onCompact={() => { reader.current?.close(); openCompact(); }} onDismissOutcome={compaction.dismissOutcome} />
          </div>
        ) : null}
        <NotificationNudge store={store} />
      </>}
    />
  );
}
