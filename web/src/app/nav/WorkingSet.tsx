import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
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
import { SessionStatusGlyph } from "../ui/Status";
import { useCheckIns } from "./check-ins";
import { difference, fingerprint, workingSet } from "./control-room";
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

/** Three immediately under a thumb. The same row scrolls through the rest of the working set. */
export function WorkingSet({ store, current, select }: Workspace) {
  const { recent, seen } = useCheckIns();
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
  const items = useMemo(() => workingSet(local.concat(remote), recent,
    current ? fingerprint(window.location.origin, current) : null), [local, remote, recent, current]);
  // A change in a worker's status can move its slot between touch and click.
  const [held, hold] = useState<typeof items | null>(null);
  useLayoutEffect(() => {
    gesture.current = null;
    if (list.current) list.current.scrollLeft = 0;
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
  const shown = held ?? items;
  if (!shown.length) return null;
  return (
    <div ref={list} data-testid="working-set" data-swipe-ignore role="group" aria-label="Active and recent chats"
      className="flex min-w-0 flex-1 snap-x snap-mandatory gap-1 overflow-x-auto overscroll-x-contain [scrollbar-width:none]"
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
        const g = gesture.current;
        if (!g || Math.abs(event.currentTarget.scrollLeft - g.start) < 8) return;
        track("nav.scroll", { via: g.via });
        gesture.current = null;
      }}>
      {shown.map(({ row, state, computer, id }, index) => {
        const title = sessionTitle(row);
        const change = difference(row, state, seen[id]);
        const busy = opening === chatKey(row, computer);
        const status = busy ? "Opening" : change === "stale" ? "Checking" : change === "stopped" ? "Stopped" : change === "step" ? "New step" : change === "update" ? "Update" : change === "reply" ? "New reply" : STATUS_LABEL[state];
        const label = [title, computer?.name, status].filter(Boolean).join(", ");
        return (
          <button key={chatKey(row, computer)} type="button" data-testid="working-chat" data-session-path={row.path}
            data-state={state} data-computer={computer?.name} aria-busy={busy} aria-label={label} title={label}
            className={cn("flex h-12 min-w-0 grow shrink-0 basis-[calc((100%-0.5rem)/3)] snap-start flex-col justify-center rounded-lg px-1.5 text-left outline-none hover:bg-foreground/[0.05] active:bg-foreground/[0.09] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:basis-32", index === 0 && "bg-foreground/[0.05]")}
            onPointerDown={() => {
              if (computer) getOmpLocal()?.expectChatOn?.(computer.url, row.path);
              else { preloadChat(); warmTail(row.path, undefined, row.activeAt); }
            }}
            onClick={() => {
              if (opening) { track("transition.repeat"); return; }
              if (!items.some(item => chatKey(item.row, item.computer) === chatKey(row, computer))) return;
              haptic("light");
              selected(row.path, "bar", !!computer, { slot: index + 1, state, change });
              if (computer) openElsewhere(row, computer, "bar");
              else select(row.path);
            }}>
            <span className="w-full truncate text-[13px] font-medium leading-5 text-foreground">{title}</span>
            <span className={cn("flex w-full items-center gap-1 text-[11px] leading-4 text-muted-foreground", state === "needs-you" && "text-warning", status === "Stopped" && "text-danger")}>
              <SessionStatusGlyph state={state} decorative />
              <span className="truncate">{busy ? status : computer?.name ?? status}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
