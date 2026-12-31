import { useMemo, useState, useSyncExternalStore } from "react";
import { ChevronRightIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { haptic } from "../../platform/haptic";
import { getOmpLocal } from "../../platform/local-mode";
import { selected } from "./transition";
import { track } from "../../platform/telemetry";
import { warmTail } from "../../runtime/offline-cache";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { isDirectorSessionPath } from "../director/director-state";
import { duplicateTitles, identityHint, isUnsentChat, otherChatsVersion, sessionTitle, subscribeLocalState } from "../session-format";
import { STATUS_LABEL, type SessionState } from "../session-status";
import { useDeletedPaths } from "../sessions/pending-delete";
import { useStoreValue } from "../store-hooks";
import { preloadChat } from "../chat-chunk";
import { BottomSheet } from "../ui/Sheet";
import { SessionPill, signalStyles, type Signal } from "./SessionPill";
import { assignIcons, chatBadge } from "./chat-icons";
import { ChatGlyph } from "./ChatGlyph";
import { useCheckIns } from "./check-ins";
import { difference, fingerprint, workingSet, type Checkpoint } from "./control-room";
import { useOpenElsewhere } from "./open-elsewhere";
import { chatKey, statusOn, useOtherComputers, type OtherComputer } from "./other-chats";
import type { OmpSessionSummary } from "../../domain/protocol";

export interface Workspace {
  store: OmpStoreApi;
  current: string | null;
  select: (path: string) => void;
}

interface Destination {
  row: OmpSessionSummary;
  computer?: OtherComputer;
  id: string;
  state: SessionState;
}

function destination(row: OmpSessionSummary, origin: string, computer?: OtherComputer): Destination {
  return { row, computer, id: fingerprint(origin, row.path), state: statusOn(row, computer, undefined) };
}

/** Keep the same local/remote ranking on the chat, home and Director screens. */
export function WorkingSet({ store, current, select }: Workspace) {
  const { recent, seen } = useCheckIns();
  const sessions = useStoreValue(store, s => s.sessions);
  const others = useOtherComputers(true, true);
  const deleted = useDeletedPaths();
  const { pending: opening, openElsewhere } = useOpenElsewhere();
  const version = useSyncExternalStore(subscribeLocalState, () => otherChatsVersion(current));
  // Local summaries are immutable. A change to one agent replaces its row,
  // not its neighbours; keep their fingerprints and read markers. A switch
  // must drop the cache too: the previously excluded chat is visible again.
  const localRows = useMemo(() => new WeakMap<OmpSessionSummary, Destination>(), [version, current]);
  const local = useMemo(() => {
    const rows: Destination[] = [];
    for (const row of sessions) {
      if (row.path === current || deleted.has(row.path) || isDirectorSessionPath(row.path) || isUnsentChat(row)) continue;
      let item = localRows.get(row);
      if (!item) {
        item = destination(row, window.location.origin);
        localRows.set(row, item);
      }
      rows.push(item);
    }
    return rows;
  }, [sessions, deleted, current, localRows]);
  const remote = useMemo(() => {
    const rows: Destination[] = [];
    for (const computer of others) {
      if (computer.state !== "online") continue;
      const origin = new URL(computer.url).origin;
      for (const row of computer.chats) {
        if (!isDirectorSessionPath(row.path) && !isUnsentChat(row)) rows.push(destination(row, origin, computer));
      }
    }
    return rows;
  }, [others]);
  const items = useMemo(() => workingSet(local.concat(remote), recent,
    current ? fingerprint(window.location.origin, current) : null), [local, remote, recent, current]);
  // A preview belongs to a particular conversation. Even if the next chat
  // has the same neighbours, return to its first recent and close the sheet.
  if (!items.length) return null;
  return <RecentSessions key={current} items={items} seen={seen} select={select} opening={opening} openElsewhere={openElsewhere} />;
}

interface RecentProps {
  items: Destination[];
  seen: Record<string, Checkpoint>;
  select: Workspace["select"];
  opening: string | null;
  openElsewhere: (row: OmpSessionSummary, computer: OtherComputer, via: "bar") => void;
}

function RecentSessions({ items, seen, select, opening, openElsewhere }: RecentProps) {
  const { icons } = useCheckIns();
  const [preview, setPreview] = useState<string | null>(null);
  // Freeze slot identities, not status. A worker finishing while the sheet
  // is open must never move a different chat under an approaching finger.
  const [order, setOrder] = useState<Destination[] | null>(null);
  const shown = useMemo(() => order && assignIcons(order, icons, []), [order, icons]);
  const open = order !== null;
  const index = Math.max(0, items.findIndex(item => chatKey(item.row, item.computer) === (opening ?? preview)));
  const focus = items[index];

  function describe({ row, computer, id, state }: Destination) {
    const change = difference(row, state, seen[id]);
    const busy = opening === chatKey(row, computer);
    const status = busy ? "Opening" : change === "stale" ? "Checking" : change === "stopped" ? "Stopped"
      : change === "step" ? "New step" : change === "update" ? "Update" : change === "reply" ? "New reply"
      : state === "idle" ? "" : STATUS_LABEL[state];
    const signal: Signal = state === "needs-you" ? "ask" : change === "stopped" ? "stopped"
      : state === "working" ? "working" : state === "unread" || change === "reply" ? "reply" : "quiet";
    return { title: sessionTitle(row), status, signal, busy, change } as const;
  }

  const previewInfo = describe(focus);
  const duplicates = open ? duplicateTitles(order.map(item => item.row)) : null;
  return (
    <>
      <SessionPill {...previewInfo} computer={focus.computer?.name} index={index} count={items.length}
        open={open}
        onPreview={slot => setPreview(chatKey(items[slot].row, items[slot].computer))}
        onOpen={() => setOrder([focus, ...items.filter(item => item !== focus)])}
      />
      <BottomSheet open={open} title="Recent sessions" testId="recent-sessions" keepRowsOnExit
        onOpenChange={next => { if (!next) setOrder(null); }}>
        <div className="space-y-1 px-3 pb-2">
          {shown?.map((saved, slot) => {
            if (!saved) return null;
            const key = chatKey(saved.row, saved.computer);
            const live = items.find(item => chatKey(item.row, item.computer) === key);
            const { row, computer, state } = live ?? saved;
            const { title, busy, status, change, signal } = describe(live ?? saved);
            const detail = [computer?.name, duplicates?.has(title) && identityHint(row), live ? status : "Unavailable"].filter(Boolean).join(" · ");
            return (
              <button key={key} type="button" data-testid="working-chat" data-session-path={row.path}
                data-state={state} data-computer={computer?.name} aria-busy={busy} disabled={!live}
                className={cn("flex min-h-14 w-full items-center gap-3 rounded-lg px-3 py-2 text-left outline-none hover:bg-foreground/5 active:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  slot === 0 && "bg-foreground/5")}
                onPointerDown={() => {
                  if (computer) getOmpLocal()?.expectChatOn?.(computer.url, row.path);
                  else { preloadChat(); warmTail(row.path, undefined, row.activeAt); }
                }}
                onClick={() => {
                  if (!live) return;
                  if (opening) { track("transition.repeat"); return; }
                  haptic("light");
                  selected(row.path, "bar", !!computer, { slot: slot + 1, state, change });
                  setOrder(null);
                  if (computer) openElsewhere(row, computer, "bar");
                  else select(row.path);
                }}>
                <span aria-hidden className={cn("grid size-9 shrink-0 place-items-center rounded-full bg-foreground/[0.07] text-sm font-medium text-muted-foreground", signalStyles[signal])}>
                  <ChatGlyph name={saved.icon.name} badge={live ? chatBadge(row, state, change) : null} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-medium">{title}</span>
                  {detail && <span className="block truncate text-[13px] text-muted-foreground">{detail}</span>}
                </span>
                <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
              </button>
            );
          })}
        </div>
      </BottomSheet>
    </>
  );
}
