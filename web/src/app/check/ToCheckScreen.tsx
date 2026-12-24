import { CheckCheckIcon, ChevronRightIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";

import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { InboxItem } from "@/domain/notification-inbox";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { UnderReply } from "../chat/UnderReply";
import { useInbox } from "../inbox/use-inbox";
import { showToast } from "../Notices";
import { useNow } from "../parts/duration";
import { LazyFileViewer, SessionResources } from "../parts/SessionResources";
import { projectLabel, relativeTime, sessionTitle } from "../session-format";
import { pendingApprovals, UNDO_WINDOW_MS } from "../sessions/pending-delete";
import { useStoreValue } from "../store-hooks";
import { EmptyState } from "../ui/EmptyState";
import { LazyMount } from "../ui/LazyMount";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { NoticeRoom } from "../ui/NoticeRoom";
import { SCREEN_HEADER_HEIGHT, ScreenHeader } from "../ui/ScreenHeader";
import { readLastTurn, type LastTurn } from "./last-turn";
import { useToCheck } from "./use-to-check";

/**
 * Finished work, one card per chat: what the agent says it did and the files it
 * made. Approve it, or send it back with what is wrong, without opening each
 * chat to find out which ones are waiting.
 */
export function ToCheckScreen({ controller, onOpen, onClose }: {
  controller: OmpSessionController;
  onOpen: (path: string) => void;
  onClose: () => void;
}): JSX.Element {
  const items = useToCheck(controller);
  const { inbox, state } = useInbox(controller);
  useEffect(() => { void inbox.refresh(); }, [inbox]);
  // By notification: a card that Undo brings back is whole at once.
  const [read] = useState(() => new Map<string, LastTurn | null>());

  const approve = useCallback((approved: readonly InboxItem[]) => {
    haptic("light");
    for (const { notificationId: id } of approved) {
      pendingApprovals.schedule(id, async () => { inbox.check([id]); }, () => undefined);
    }
    showToast(approved.length === 1 ? "Approved" : `${approved.length} approved`, "success", {
      label: "Undo",
      onClick: () => { for (const { notificationId } of approved) pendingApprovals.undo(notificationId); },
    }, { kind: "undo", group: "approved", durationMs: UNDO_WINDOW_MS });
  }, [inbox]);

  return (
    <main className="flex h-[calc(100%-var(--kb,0px))] min-h-0 flex-col overflow-y-auto overscroll-contain bg-background" data-testid="to-check">
      <header className="sticky top-0 z-sticky border-b border-hairline bg-background">
        <ScreenHeader title="To check" onBack={onClose} />
      </header>
      <NoticeRoom below={SCREEN_HEADER_HEIGHT} />
      <div className="flex-1 space-y-3 px-3 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] pt-3">
        {items.length === 0 ? (
          state.phase === "idle" || state.phase === "loading" ? null : (
            <EmptyState
              className="pt-16"
              testId="to-check-empty"
              icon={<CheckCheckIcon />}
              title={state.phase === "offline" ? "Can’t reach your computer" : "Nothing to check"}
              description={state.phase === "offline"
                ? "Finished work shows here once Pulse is connected again."
                : "When an agent finishes work, it waits here until you approve it or send it back."}
              action={state.phase === "offline" ? { label: "Try again", onClick: () => void inbox.refresh() } : undefined}
            />
          )
        ) : items.map((item) => (
          <CheckCard key={item.sessionPath} item={item} read={read} controller={controller} mayDecide={state.canMutate === true} onApprove={approve} onOpen={onOpen} />
        ))}
        {items.length > 2 && state.canMutate === true ? (
          <Button variant="ghost" className="w-full text-muted-foreground" data-testid="approve-all" onClick={() => approve(items)}>
            Approve all {items.length}
          </Button>
        ) : null}
      </div>
    </main>
  );
}

function CheckCard({ item, read, controller, mayDecide, onApprove, onOpen }: {
  item: InboxItem;
  /** The turns read so far, by notification. */
  read: Map<string, LastTurn | null>;
  controller: OmpSessionController;
  mayDecide: boolean;
  onApprove: (items: readonly InboxItem[]) => void;
  onOpen: (path: string) => void;
}): JSX.Element {
  const path = item.sessionPath;
  const row = useStoreValue(controller.getStore(), (state) => state.sessions.find((session) => session.path === path) ?? null);
  const card = useRef<HTMLElement>(null);
  const [near, setNear] = useState(false);
  const [turn, setTurn] = useState(() => read.get(item.notificationId));
  const [replying, setReplying] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const [fileOpen, setFileOpen] = useState(false);
  const now = useNow(true);

  useEffect(() => {
    const element = card.current;
    if (near || !element) return;
    // A chat is read when its card is about to be seen: thirty waiting chats are thirty transcripts.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: "50% 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);
  const id = item.notificationId;
  useEffect(() => {
    if (!near || read.has(id)) return;
    const stop = new AbortController();
    const settle = (last: LastTurn | null) => {
      if (stop.signal.aborted) return;
      read.set(id, last);
      setTurn(last);
    };
    // Unreadable, or a file from another omp: the notification still says how it ended.
    readLastTurn(path, stop.signal).then(settle, () => settle(null));
    return () => stop.abort();
    // The id changes when the chat finishes another turn, and what is shown stays until that one is here.
  }, [near, path, id, read]);

  const openFile = useCallback((target: string) => { setFile(target); setFileOpen(true); }, []);
  const title = row ? sessionTitle(row) : item.title;
  const where = [row?.cwd ? projectLabel(row) : null, item.at ? relativeTime(item.at, now) : null].filter(Boolean).join(" · ");
  return (
    <article ref={card} data-testid="check-card" data-session={path} aria-label={title}
      className="overflow-hidden rounded-[var(--radius-xl)] border border-hairline bg-surface-1">
      <button type="button" data-testid="check-open" onClick={() => onOpen(path)}
        className="flex min-h-14 w-full items-center gap-2 px-4 pb-1 pt-3 text-left outline-none active:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-ui font-semibold text-foreground">{title}</span>
          <span className="block truncate text-meta text-muted-foreground">{where}</span>
        </span>
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
      </button>
      <SessionResources sessionPath={path}>
        <div className="space-y-3 px-4 pb-3 pt-1">
          {turn?.asked ? (
            <p data-testid="check-asked" className="line-clamp-2 border-l-2 border-hairline pl-2.5 text-meta text-muted-foreground break-words">{turn.asked}</p>
          ) : null}
          <Reply text={turn?.reply?.text || item.body} />
          {/* Everything it could still ask for has been: `readLastTurn`. */}
          {turn ? <UnderReply session={path} summary={turn} settled hasEarlier={false} onOpen={openFile}>{null}</UnderReply> : null}
        </div>
      </SessionResources>
      {/* Once the card holds all it will: a reply that loaded moved Approve from under the thumb. */}
      {!mayDecide || turn === undefined ? null : replying ? (
        <SendBack controller={controller} item={item} onCancel={() => setReplying(false)} />
      ) : (
        <div className="flex gap-2 border-t border-hairline p-3">
          <Button variant="secondary" className="flex-1" data-testid="check-send-back" onClick={() => setReplying(true)}>Send back</Button>
          <Button variant="primary" className="flex-1" data-testid="check-approve" onClick={() => onApprove([item])}>Approve</Button>
        </div>
      )}
      {file !== null ? (
        <LazyMount open={fileOpen} onClose={() => setFileOpen(false)}>
          <LazyFileViewer open={fileOpen} onOpenChange={setFileOpen} path={file} sessionPath={path} />
        </LazyMount>
      ) : null}
    </article>
  );
}

/** The reply, cut short until it is asked for. */
function Reply({ text }: { text: string }): JSX.Element | null {
  const body = useRef<HTMLDivElement>(null);
  const [all, setAll] = useState(false);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const element = body.current;
    if (!element || all) return;
    const measure = () => setCut(element.scrollHeight > element.clientHeight + 8);
    measure();
    // Pictures and code arrive after the text.
    const observer = new ResizeObserver(measure);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [text, all]);
  if (!text.trim()) return null;
  return (
    <div>
      <div ref={body} data-testid="check-reply"
        className={cn("overflow-hidden text-body", !all && "max-h-56", cut && !all && "[mask-image:linear-gradient(to_bottom,black_70%,transparent)]")}>
        <Markdown>{text}</Markdown>
      </div>
      {cut && !all ? (
        <button type="button" data-testid="check-reply-all" onClick={() => setAll(true)}
          className="-mb-3 min-h-11 text-meta font-medium text-primary-text outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Read all of it
        </button>
      ) : null}
    </div>
  );
}

function SendBack({ controller, item, onCancel }: { controller: OmpSessionController; item: InboxItem; onCancel: () => void }): JSX.Element {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const scroller = form.current?.closest("main");
    if (!scroller) return;
    // The form opens below a long reply, and the keyboard then takes the buttons' place.
    const observer = new ResizeObserver(() => form.current?.scrollIntoView({ block: "nearest" }));
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      // Saved on the phone first, so it goes out later when the computer is away.
      await controller.sendPrompt(text, [], item.sessionPath, () => {
        // The daemon does the same once the agent starts, which may be a while.
        controller.notificationInbox.check([item.notificationId]);
        showToast("Sent back", "success");
      });
    } catch (error) {
      setSending(false);
      showToast(humanizeDaemonError(error), "error");
    }
  };
  return (
    <div ref={form} className="space-y-2 border-t border-hairline p-3">
      <Textarea autoFocus value={text} onChange={(event) => setText(event.target.value)} rows={3} className="resize-none" data-testid="check-reply-input"
        placeholder="What needs changing?" aria-label="What needs changing?" disabled={sending} />
      <div className="flex gap-2">
        <Button variant="ghost" className="flex-1" onClick={onCancel} disabled={sending}>Cancel</Button>
        <Button variant="primary" className="flex-1" data-testid="check-reply-send" onClick={() => void send()} disabled={sending || !text.trim()}>
          {sending ? "Sending…" : "Send back"}
        </Button>
      </div>
    </div>
  );
}
