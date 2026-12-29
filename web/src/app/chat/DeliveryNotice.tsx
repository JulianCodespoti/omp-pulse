import { XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ComponentProps, type PointerEvent } from "react";

import { getOfflineQueueNamespace } from "@/runtime/offline-queue";
import { SWIPE_DISTANCE } from "../toast-stack";
import { IconAction } from "../ui/IconAction";

const STORAGE = "omp-hidden-delivery-notices";
const MAX_HIDDEN = 256;

function readHidden(): Set<string> {
  try {
    const ids = JSON.parse(localStorage.getItem(STORAGE) ?? "[]");
    if (Array.isArray(ids)) return new Set(ids.slice(-MAX_HIDDEN).filter(id => typeof id === "string"));
  } catch { /* Storage can be disabled in a WebView. */ }
  return new Set();
}

/** Acknowledging a notice never mutates a send. Keep only stable IDs across
 * visits, never preview text (the fallback identity for old queue frames). */
export function useDeliveryNotices(sessionPath: string | null, ids: string[]) {
  const prefix = JSON.stringify([getOfflineQueueNamespace(), sessionPath]) + ":";
  const [hidden, setHidden] = useState(readHidden);
  const isHidden = (id: string) => hidden.has(prefix + id);
  // Old queue frames without IDs can only be recognised while present. If
  // the same words are queued again later, that's a new notice.
  useLayoutEffect(() => {
    const temporary = prefix + "temporary:";
    for (const key of hidden) {
      if (!key.startsWith(temporary) || ids.includes(key.slice(prefix.length))) continue;
      const current = new Set(ids.map(id => prefix + id));
      setHidden(new Set([...hidden].filter(id => !id.startsWith(temporary) || current.has(id))));
      break;
    }
  }, [hidden, ids, prefix]);
  function dismiss(notices: string[]) {
    const add = (current: Set<string>, persist: boolean) => {
      const next = new Set(current);
      for (const id of notices) if (!persist || !id.startsWith("temporary:")) next.add(prefix + id);
      return next.size > MAX_HIDDEN ? new Set([...next].slice(-MAX_HIDDEN)) : next;
    };
    setHidden(current => add(current, false));
    // Merge with dismissals from other chats/windows, not a stale snapshot.
    try { localStorage.setItem(STORAGE, JSON.stringify([...add(readHidden(), true)])); }
    catch { /* Hiding still works for this visit. */ }
  }
  return { isHidden, dismiss };
}

/** Horizontal drags belong to the notice. Leave vertical movement to the
 * transcript and capture only after slop so the action buttons work. */
export function DeliveryNotice({ dismiss, brief, paused, children, ...props }: ComponentProps<"li"> & {
  dismiss: () => void;
  brief?: boolean;
  paused?: boolean;
}) {
  const drag = useRef<{ pointer: number; x: number; y: number; claimed: boolean } | null>(null);
  const item = useRef<HTMLLIElement>(null);
  const [held, setHeld] = useState(false);
  const [focused, setFocused] = useState(false);
  const expire = useEffectEvent(dismiss);
  useEffect(() => {
    const el = item.current;
    if (!el || held || focused || paused) return;
    // Give the reader a full window after returning to the app. The only
    // record of a failed send might have arrived while the phone was locked.
    let timer: number | undefined;
    let visible = false;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!document.hidden && visible && !el.querySelector("details[open]")) timer = window.setTimeout(() => expire(), brief ? 10_000 : 45_000);
    };
    // A reader several pages back has not yet seen the failure.
    const observer = new IntersectionObserver(entries => {
      visible = !!entries.at(-1)?.isIntersecting;
      schedule();
    });
    observer.observe(el);
    el.addEventListener("toggle", schedule, true);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      observer.disconnect();
      el.removeEventListener("toggle", schedule, true);
      document.removeEventListener("visibilitychange", schedule);
      window.clearTimeout(timer);
    };
  }, [held, focused, paused, brief]);

  function finish(event: PointerEvent<HTMLLIElement>) {
    const start = drag.current;
    if (!start || event.pointerId !== start.pointer) return;
    drag.current = null;
    setHeld(false);
    if (!start.claimed) return;
    const el = event.currentTarget;
    el.style.transition = "";
    el.style.translate = "";
    el.style.opacity = "";
    if (event.type === "pointerup" && Math.abs(event.clientX - start.x) >= SWIPE_DISTANCE) dismiss();
  }

  return (
    <li
      {...props}
      ref={item}
      data-swipe-ignore=""
      className={`relative touch-pan-y select-none motion-safe:transition-[translate,opacity] ${props.className}`}
      onFocus={event => setFocused(event.target.matches(":focus-visible"))}
      onBlur={() => setFocused(false)}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault(); // Keep the keyboard and the tap target in place.
        drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, claimed: false };
        setHeld(true);
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (!start || start.pointer !== event.pointerId) return;
        const el = event.currentTarget, dx = event.clientX - start.x;
        if (!start.claimed) {
          const dy = event.clientY - start.y;
          if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
          if (Math.abs(dx) <= Math.abs(dy)) return finish(event);
          start.claimed = true;
          el.setPointerCapture(event.pointerId);
          el.style.transition = "none";
        }
        el.style.translate = `${dx}px`;
        el.style.opacity = String(Math.max(0.25, 1 - Math.abs(dx) / 160));
      }}
      onPointerLeave={event => { if (event.pointerType === "mouse" && !drag.current?.claimed) finish(event); }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={event => { if (event.target === event.currentTarget) finish(event); }}
    >
      {children}
      <IconAction className="absolute right-1.5 bottom-1.5" Icon={XIcon} label="Dismiss notification" onClick={dismiss} />
    </li>
  );
}
