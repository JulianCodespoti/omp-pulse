import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeftIcon, ArrowRightIcon, PencilIcon, PlusIcon } from "lucide-react";
import { readDraft } from "../composer/use-draft";
import { useLongPress } from "../hooks/use-long-press";
import { showToast } from "../Notices";
import { BottomSheet } from "../ui/Sheet";
import { chatIcons, chatLabel, drawerIcon } from "./chat-icons";
import { useChatTabs } from "./chat-tabs";
import { haptic } from "../../platform/haptic";
import { getOmpLocal } from "../../platform/local-mode";
import { selected } from "./transition";
import { track } from "../../platform/telemetry";
import { warmTail } from "../../runtime/offline-cache";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { isDirectorSessionPath } from "../director/director-state";
import { isUnsentChat, otherChatsVersion, sessionTitle, subscribeLocalState } from "../session-format";
import { STATUS_LABEL, type SessionState } from "../session-status";
import { useDeletedPaths } from "../sessions/pending-delete";
import { useStoreValue } from "../store-hooks";
import { preloadChat } from "../chat-chunk";
import { StatusDot } from "../ui/Status";
import { useCheckIns } from "./check-ins";
import { difference, fingerprint } from "./control-room";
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

function updateEdges(el: HTMLDivElement) {
  el.toggleAttribute("data-more", Math.ceil(el.scrollLeft + el.clientWidth) < el.scrollWidth);
  el.toggleAttribute("data-scrolled", el.scrollLeft > 1);
}

/** Keep the selected chat in the strip, joined to its own editor. */
export function WorkingSet({ store, current, select, onNewChat }: Workspace & { onNewChat?: () => void }) {
  const { icons, recent, seen } = useCheckIns();
  const sessions = useStoreValue(store, s => s.sessions);
  const others = useOtherComputers(true, true);
  const deleted = useDeletedPaths();
  const { pending: opening, openElsewhere } = useOpenElsewhere();
  const list = useRef<HTMLDivElement>(null);
  // scroll events also fire for snapping and after a switch resets the strip.
  // Count one move per touch or wheel burst, not one per frame.
  const gesture = useRef<{ start: number; via: "wheel" | "touch" } | null>(null);
  const wheel = useRef(-Infinity);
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
  const active = useMemo<Destination | null>(() => {
    if (!current || isDirectorSessionPath(current)) return null;
    const row = sessions.find(s => s.path === current) ?? { path: current, title: "Chat" };
    return { row, id: fingerprint(window.location.origin, current), state: "idle" };
  }, [current, sessions]);
  const rows = useMemo(() => local.concat(remote), [local, remote]);
  const { items, labels, actions, latest } = useChatTabs(rows, recent, active);
  // Defer both the reorder and the scroll that reveals the active chat.
  // Otherwise a reply can slide the intended tab away under a fingertip.
  const [held, hold] = useState<typeof items | null>(null);
  const shown = held ?? items;
  const [editing, edit] = useState<string | null>(null);
  const [name, setName] = useState("");
  const press = useLongPress();
  const index = items.findIndex(item => item.id === editing);
  const target = items[index];
  const drafts = useMemo(() => new Map<string, boolean>(), [current]);
  const hasDraft = (path: string) => {
    if (!drafts.has(path)) drafts.set(path, !!readDraft(path).trim());
    return drafts.get(path);
  };
  const reveal = (id: string) => {
    const el = list.current;
    const tab = el?.querySelector<HTMLElement>(`[data-tab="${id}"]`);
    if (!el || !tab) return;
    // Returning to the first chat also brings New chat back into view.
    const start = tab === el.querySelector("[data-tab]") ? 0 : tab.offsetLeft;
    const end = tab === el.lastElementChild ? el.scrollWidth : tab.offsetLeft + tab.offsetWidth;
    if (start < el.scrollLeft) el.scrollLeft = start;
    else if (end > el.scrollLeft + el.clientWidth) el.scrollLeft = end - el.clientWidth;
  };
  const activeId = active?.id;
  const activeSlot = shown.findIndex(item => item.id === activeId);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const resize = () => {
      if (activeId) reveal(activeId);
      updateEdges(el);
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeId, activeSlot, labels, shown.length]);
  function close(item: Destination) {
    const at = items.findIndex(candidate => chatKey(candidate.row, candidate.computer) === chatKey(item.row, item.computer));
    if (at < 0) return;
    const here = items[at] === active;
    const next = items[at + 1] ?? items[at - 1];
    if (!next || opening) return;
    actions.close(item.id);
    edit(null);
    if (here) {
      if (next.computer) openElsewhere(next.row, next.computer, "bar");
      else select(next.row.path);
    }
    showToast("Tab closed", "info", {
      label: "Undo",
      onClick: () => {
        actions.restore(item.id);
        if (here) select(item.row.path);
      },
    }, { kind: "undo", durationMs: 5000, group: "tab-close" });
  }
  useLayoutEffect(() => {
    gesture.current = null;
    edit(null);
    hold(null);
  }, [current]);
  useLayoutEffect(() => {
    if (!held) return;
    let frame = 0;
    const release = () => { frame = requestAnimationFrame(() => hold(null)); };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    document.addEventListener("visibilitychange", release);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      document.removeEventListener("visibilitychange", release);
    };
  }, [held]);
  const taken = new Set<string>();
  if (!shown.length && !onNewChat) return null;
  return <>
    <div ref={list} data-testid="working-set" data-swipe-ignore role="group" aria-label="Conversation tabs"
      className="no-scrollbar relative flex min-w-0 flex-1 touch-pan-x overflow-x-auto overscroll-x-contain"
      onPointerDownCapture={event => {
        hold(items);
        gesture.current = { start: event.currentTarget.scrollLeft, via: "touch" };
      }}
      onPointerUp={() => { gesture.current = null; }}
      onWheel={event => {
        if (event.timeStamp - wheel.current > 250) gesture.current = { start: event.currentTarget.scrollLeft, via: "wheel" };
        wheel.current = event.timeStamp;
      }}
      onScroll={event => {
        updateEdges(event.currentTarget);
        const g = gesture.current;
        if (!g || Math.abs(event.currentTarget.scrollLeft - g.start) < 8) return;
        track("nav.scroll", { via: g.via });
        gesture.current = null;
      }}>
      {onNewChat && (
        <button type="button" data-testid="tab-new-chat" aria-label="New chat"
          className="mr-1 flex size-11 shrink-0 items-center justify-center rounded-xl text-primary-text outline-none active:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => { haptic("light"); onNewChat(); }}>
          <PlusIcon aria-hidden className="size-7 rounded-full bg-primary/15 p-1" />
        </button>
      )}
      {shown.map((item, slot) => {
        const { row, state, computer, id } = item;
        const title = sessionTitle(row);
        const change = difference(row, state, seen[id]);
        const busy = opening === chatKey(row, computer);
        const status = busy ? "Opening" : change === "stale" ? "Checking" : change === "stopped" ? "Stopped" : change === "step" ? "New step" : change === "update" ? "Update" : change === "reply" ? "New reply" : STATUS_LABEL[state];
        const here = !computer && row.path === current;
        const draft = !here && !computer && hasDraft(row.path);
        const glyph = icons[id]?.name ?? drawerIcon(item);
        const [Glyph] = chatIcons[glyph];
        const base = labels[id] || chatLabel(title);
        let text = base;
        for (let n = 2; taken.has(text); n++) text = `${base} ${n}`;
        taken.add(text);
        const label = [title, computer?.name, here ? "Current chat" : status, draft && "Draft"].filter(Boolean).join(", ");
        const tone = change === "stale" ? null : change === "stopped" ? "danger" : state === "needs-you" ? "warning"
          : state === "working" ? "running" : state === "unread" ? "unread" : null;
        const manage = () => { setName(labels[id] || ""); edit(id); };
        return (
          <div key={chatKey(row, computer)} data-tab={id} data-active={here || undefined} className="composer-tab">
            <button type="button" data-testid="working-chat" data-session-path={row.path} aria-current={here ? "page" : undefined}
              data-state={state} data-computer={computer?.name} aria-busy={busy} aria-label={label} title={label}
              className="flex h-11 min-w-11 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onContextMenu={event => { event.preventDefault(); manage(); }}
              onPointerMove={press.onPointerMove} onPointerUp={press.onPointerUp} onPointerLeave={press.onPointerLeave} onPointerCancel={press.onPointerCancel}
              onPointerDown={event => {
                press.onPointerDown(event, manage);
                if (here) return;
                if (computer) getOmpLocal()?.expectChatOn?.(computer.url, row.path);
                else { preloadChat(); warmTail(row.path, undefined, row.activeAt); }
              }}
              onClick={() => {
                if (press.shouldSuppressClick()) { press.consumeFired(); return; }
                if (here) { manage(); return; }
                if (opening) { track("transition.repeat"); return; }
                if (!items.some(candidate => chatKey(candidate.row, candidate.computer) === chatKey(row, computer))) return;
                haptic("light");
                selected(row.path, "bar", !!computer, { slot: slot + 1, state, change });
                if (computer) openElsewhere(row, computer, "bar");
                else select(row.path);
              }}>
              <span aria-hidden data-chat-icon={glyph} className="relative shrink-0">
                <Glyph size={16} strokeWidth={1.75} className={here ? "text-primary-text" : undefined} />
                {!here && tone ? <StatusDot tone={tone} className="absolute -right-0.5 -top-0.5 ring-1 ring-background" /> : null}
              </span>
              <span className="truncate">{text}{computer && <span className="text-tertiary"> · {computer.name}</span>}</span>
              {draft && <PencilIcon aria-hidden size={12} className="shrink-0 text-primary-text" />}
            </button>
          </div>
        );
      })}
    </div>
    {target && (
      <BottomSheet title="Chat tab" description={sessionTitle(target.row)} open onOpenChange={open => { if (!open) edit(null); }}>
        <div className="space-y-3 px-4 pb-4">
          <label className="block text-meta text-muted-foreground">Tab name
            <input maxLength={12} value={name} placeholder={chatLabel(sessionTitle(target.row))}
              className="mt-1 block h-11 w-full rounded-xl bg-surface-2 px-3 text-foreground"
              onChange={event => setName(event.target.value)} />
          </label>
          <button type="button" className="h-11 w-full rounded-xl bg-primary text-primary-foreground"
            onClick={() => { actions.rename(target.id, name.trim()); edit(null); }}>Save name</button>
          <div className="flex gap-2">
            {([-1, 1] as const).map(dir => {
              const other = items[index + dir];
              return <button type="button" key={dir} disabled={!other} className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-surface-2 disabled:opacity-40"
                onClick={() => { actions.move(target.id, other.id, latest); edit(null); requestAnimationFrame(() => reveal(target.id)); }}>
                {dir < 0 ? <><ArrowLeftIcon size={16} /> Move left</> : <>Move right <ArrowRightIcon size={16} /></>}
              </button>;
            })}
          </div>
          {items.length > 1 && <button type="button" className="h-11 w-full" onClick={() => close(target)}>Close tab</button>}
          <p className="text-note text-muted-foreground">Closing a tab keeps the chat, its draft and any running work.</p>
        </div>
      </BottomSheet>
    )}
  </>;
}
