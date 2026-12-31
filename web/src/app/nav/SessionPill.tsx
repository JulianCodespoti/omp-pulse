import { ChevronRightIcon } from "lucide-react";
import { useRef } from "react";
import { cn } from "@/lib/utils";
import { prefersReducedMotion } from "../../platform/appearance";
import { haptic } from "../../platform/haptic";
import { track } from "../../platform/telemetry";
import { useLongPress } from "../hooks/use-long-press";

// Keep reply and running distinct even with Pulse's blue accent selected.
export const signalStyles = {
  quiet: "",
  ask: "bg-dot-warning/15 text-warning border-dot-warning/25",
  working: "bg-dot-running/15 text-running border-dot-running/25",
  reply: "bg-violet-400/15 text-violet-700 dark:text-violet-300 border-violet-400/25",
  stopped: "bg-dot-danger/15 text-danger border-dot-danger/25",
};
export type Signal = keyof typeof signalStyles;

interface PillProps {
  index: number;
  count: number;
  title: string;
  status: string;
  computer?: string;
  busy: boolean;
  signal: Signal;
  open: boolean;
  onOpen: () => void;
  onPreview: (index: number) => void;
}

/** Swipes only preview. A session switch always requires choosing a sheet row. */
export function SessionPill({ index, count, title, status, computer, busy, signal, open, onOpen, onPreview }: PillProps) {
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const label = useRef<HTMLSpanElement>(null);
  const skipClick = useRef(false);
  const lastWheel = useRef(-Infinity);
  function finishDrag() {
    drag.current = null;
    if (label.current) label.current.style.transform = "";
  }

  const hold = useLongPress(() => {
    finishDrag();
    skipClick.current = true;
    onOpen();
  });

  function slide(by: number, via: "touch" | "wheel" | "keyboard") {
    const next = index + by;
    if (next < 0 || next >= count) return;
    haptic("selection");
    track("nav.scroll", { via });
    onPreview(next);
    if (!prefersReducedMotion()) {
      label.current?.animate?.([{ transform: `translateX(${by * 32}px)`, opacity: 0.25 }, { transform: "translateX(0)", opacity: 1 }],
        { duration: 170, easing: "ease-out" });
    }
  }

  // A small moving window rather than twelve tiny targets under the title.
  const dots = Math.min(count, 3);
  const start = Math.max(0, Math.min(index - 1, count - dots));
  return (
    <div className="session-pill min-w-0 max-w-60 flex-[3_1_0%]" data-testid="working-set" data-swipe-ignore>
      <button type="button" aria-haspopup="dialog" aria-expanded={open} aria-busy={busy}
        data-testid="session-pill" data-signal={signal} data-computer={computer}
        aria-label={["Recent sessions", title, computer, status, `${index + 1} of ${count}`].filter(Boolean).join(", ")}
        className="relative flex h-[52px] w-full touch-none select-none items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onContextMenu={event => event.preventDefault()}
        onPointerDown={event => {
          if (event.button !== 0 || event.isPrimary === false) return;
          skipClick.current = false;
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          hold.onPointerDown(event);
        }}
        onPointerMove={event => {
          const point = drag.current;
          if (!point || point.id !== event.pointerId) return;
          hold.onPointerMove(event);
          const x = event.clientX - point.x;
          const y = event.clientY - point.y;
          if (Math.hypot(x, y) > 10) skipClick.current = true;
          if (label.current && !prefersReducedMotion()) {
            label.current.style.transform = `translateX(${Math.max(-44, Math.min(44, x / 2))}px)`;
          }
        }}
        onPointerUp={event => {
          const point = drag.current;
          if (!point || point.id !== event.pointerId) return;
          finishDrag();
          hold.onPointerUp();
          const x = event.clientX - point.x, y = event.clientY - point.y;
          if (Math.hypot(x, y) > 10) skipClick.current = true;
          if (Math.abs(x) > Math.abs(y) && Math.abs(x) >= 28) slide(x < 0 ? 1 : -1, "touch");
          else if (y <= -28 && Math.abs(y) > Math.abs(x)) onOpen();
        }}
        onPointerCancel={event => {
          if (drag.current?.id !== event.pointerId) return;
          finishDrag();
          hold.onPointerCancel();
        }}
        onWheel={event => {
          if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
          const first = event.timeStamp - lastWheel.current > 200;
          lastWheel.current = event.timeStamp;
          if (first) slide(Math.sign(event.deltaX), "wheel");
        }}
        onKeyDown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          slide(event.key === "ArrowLeft" ? -1 : 1, "keyboard");
        }}
        onClick={event => {
          if (event.detail && skipClick.current) return;
          onOpen();
        }}>
        <span className={cn("flex h-[38px] w-full items-center gap-2 overflow-hidden rounded-full border border-hairline bg-surface-1 pl-4 pr-3 text-sm font-medium transition-colors active:bg-surface-2 motion-reduce:transition-none",
          count > 1 && "-translate-y-0.5", signalStyles[signal])}>
          <span className="min-w-0 flex-1 overflow-hidden">
            <span ref={label} className="flex items-center gap-2">
              {signal !== "quiet" && <span className="size-1.5 shrink-0 rounded-full bg-current" />}
              <span className="truncate text-foreground" aria-live="polite">{busy ? "Opening…" : title}</span>
            </span>
          </span>
          <ChevronRightIcon aria-hidden className="size-4 shrink-0 opacity-70" />
        </span>
        {count > 1 && <span aria-hidden className="absolute inset-x-0 bottom-px flex items-center justify-center gap-1">
          {Array.from({ length: dots }, (_, i) => <span key={i} className={cn("h-[3px] rounded-full transition-[width] motion-reduce:transition-none",
            i + start === index ? "w-3 bg-foreground/55" : "w-[3px] bg-foreground/25")} />)}
        </span>}
      </button>
    </div>
  );
}
