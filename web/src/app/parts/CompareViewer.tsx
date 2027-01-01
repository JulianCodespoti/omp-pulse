"use client";

import { ChevronsLeftRightIcon, XIcon } from "lucide-react";
import { useEffectEvent, useLayoutEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from "react";

import { Stage, StageAction, StageBar } from "@/app/ui/Stage";
import { Spinner } from "@/components/ui/spinner";
import { prefersReducedMotion } from "@/platform/appearance";
import { haptic } from "@/platform/haptic";
import { clampView, dismissPicture, DISMISS_FADE_PX, DOUBLE_TAP_MS, DOUBLE_TAP_SCALE, TAP_SLOP_PX, zoomView, type Point, type View } from "./picture-gestures";

/** A null source is still on its way unless marked failed. Each side can arrive independently. */
export interface ComparedPicture {
  src: string | null;
  alt?: string;
  mimeType?: string;
  failed?: boolean;
}

/** Compare two captures of the same page. Its top left, not its centre, is common to both. */
export function CompareViewer({ before, after, open, onOpenChange, actions }: {
  before: ComparedPicture;
  after: ComparedPicture;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Extra StageActions for the trailing side of the top bar. */
  actions?: ReactNode;
}): JSX.Element {
  const grip = useRef<HTMLDivElement>(null);
  return (
    <Stage title="Compare images" open={open} onOpenChange={onOpenChange} initialFocus={grip} className="bg-transparent">
      <Surface before={before} after={after} grip={grip} onClose={() => onOpenChange(false)} />
      <StageBar>
        <StageAction Icon={XIcon} label="Close comparison" onClick={() => onOpenChange(false)} />
        {actions && <div className="flex">{actions}</div>}
      </StageBar>
    </Stage>
  );
}

type ElementRef = RefObject<HTMLDivElement | null>;

function Side({ picture, side, plate, measure }: {
  picture: ComparedPicture;
  side: "before" | "after";
  plate: ElementRef;
  measure: RefObject<(() => void) | null>;
}) {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const failed = picture.failed || status === "failed";
  // Keep the two transform origins mounted while a source arrives or is retried.
  useLayoutEffect(() => { setStatus("loading"); }, [picture.src]);
  useLayoutEffect(() => { measure.current?.(); }, [measure, status, picture.src, failed]);
  return (
    <>
      <div ref={plate} className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 will-change-transform">
        {!failed && picture.src && (
          <img
            key={picture.src}
            alt={picture.alt ?? ""}
            src={picture.src}
            referrerPolicy="no-referrer"
            draggable={false}
            onLoad={() => setStatus("ready")}
            onError={() => setStatus("failed")}
            className={status === "ready" ? "block h-auto w-full" : "invisible"}
            style={picture.mimeType === "image/svg+xml" ? { backgroundColor: "white" } : undefined}
          />
        )}
      </div>
      {failed || status === "loading" ? (
        <div className={`absolute inset-y-0 grid w-1/2 place-items-center px-5 text-center text-ui text-white/75 ${side === "before" ? "left-0" : "right-0"}`}>
          {failed ? <span role="alert">Couldn’t load {side} image</span> : <Spinner size={24} label={`Loading ${side} image`} />}
        </div>
      ) : null}
    </>
  );
}

const LABEL = "glass-pill absolute bottom-[max(1rem,env(safe-area-inset-bottom))] rounded-full px-3 py-1 text-meta font-medium text-foreground will-change-[opacity]";

/** This mounts with the popup, not when the caller requests it (a frame before there is a stage). */
function Surface({ before, after, grip, onClose }: {
  before: ComparedPicture;
  after: ComparedPicture;
  grip: ElementRef;
  onClose: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const left = useRef<HTMLDivElement>(null), right = useRef<HTMLDivElement>(null);
  const clip = useRef<HTMLDivElement>(null), counter = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLSpanElement>(null), second = useRef<HTMLSpanElement>(null);
  const measure = useRef<(() => void) | null>(null);
  const close = useEffectEvent(onClose);

  useLayoutEffect(() => {
    const root = stage.current, a = left.current, b = right.current;
    const mask = clip.current, inside = counter.current, rule = line.current, handle = grip.current;
    const labelA = first.current, labelB = second.current;
    if (!root || !a || !b || !mask || !inside || !rule || !handle || !labelA || !labelB) return;

    let width = 0, height = 0, fitWidth = 0, fitHeight = 0, visible = 0, lineScale = 1, radius = 0;
    let fraction = 0.5, x = 0, introduce = true;
    const view: View = { s: 1, tx: 0, ty: 0 };
    const moving = [mask, inside, rule, handle];
    const reveal = (position: number, duration = 0) => {
      // Only the clipping window moves. Its opaque black backing hides the other page even
      // below a shorter screenshot, and the counter-translation keeps every column registered.
      x = (width - visible) / 2 + position * visible;
      const step = duration && !prefersReducedMotion() ? `transform ${duration}ms cubic-bezier(.2,.7,.25,1)` : "";
      for (const node of moving) node.style.transition = step;
      mask.style.transform = `translateX(${x - width}px)`;
      inside.style.transform = `translateX(${width - x}px)`;
      rule.style.transform = `translateX(${x}px) scaleY(${lineScale})`;
      // At either end leave a whole finger's target to bring it back, even while zoomed.
      handle.style.transform = `translateX(${Math.max(radius, Math.min(width - radius, x))}px)`;
      labelA.style.opacity = String(Math.max(0, Math.min(1, (position - 0.1) * 6)));
      labelB.style.opacity = String(Math.max(0, Math.min(1, (0.9 - position) * 6)));
      handle.setAttribute("aria-valuenow", String(Math.round(position * 100)));
    };
    const slide = (position: number, duration = 0) => {
      const next = Math.max(0, Math.min(1, position));
      if (next === fraction) return;
      if (next === 0 || next === 1 || (fraction < 0.5 && next >= 0.5) || (fraction > 0.5 && next <= 0.5)) haptic("selection");
      fraction = next;
      reveal(fraction, duration);
    };
    const apply = (animate = false, resized = false) => {
      clampView(view, fitWidth * view.s - width, fitHeight * view.s - height);
      const transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.s})`;
      a.style.transition = b.style.transition = animate && !prefersReducedMotion() ? "transform 180ms ease-out" : "";
      a.style.transform = b.style.transform = transform;
      root.style.cursor = view.s > 1 ? "grab" : "ew-resize";
      // Panning and most pinches leave the entire reveal stack stationary.
      const span = Math.min(width, fitWidth * view.s), scale = Math.min(1, fitHeight * view.s / height);
      if (!resized && span === visible && scale === lineScale) return;
      visible = span;
      lineScale = scale;
      reveal(fraction, animate ? 180 : 0);
    };
    const resize = () => {
      width = root.clientWidth;
      height = root.clientHeight;
      if (!width || !height) return;
      radius = handle.offsetWidth / 2;
      const one = a.querySelector("img"), two = b.querySelector("img");
      const ratio = Math.max(one?.naturalWidth ? one.naturalHeight / one.naturalWidth : 0, two?.naturalWidth ? two.naturalHeight / two.naturalWidth : 0);
      fitWidth = ratio ? Math.min(width, height / ratio) : width;
      fitHeight = ratio ? fitWidth * ratio : height;
      // Same box, hence the same origin for zooming. Only a resize or decode changes layout.
      a.style.width = b.style.width = `${fitWidth}px`;
      a.style.height = b.style.height = `${fitHeight}px`;
      apply(false, true);
      if (!introduce || !one?.naturalWidth || !two?.naturalWidth || prefersReducedMotion()) return;
      introduce = false;
      const distance = Math.min(80, visible * 0.18);
      for (const node of moving) {
        const to = node.style.transform;
        const from = `translateX(${node === inside ? distance : -distance}px) ${to}`;
        node.animate([{ transform: from }, { transform: to }], { duration: 460, easing: "cubic-bezier(.2,.75,.25,1)" });
      }
    };
    measure.current = resize;
    const observer = new ResizeObserver(resize);
    observer.observe(root);
    resize();

    const pointers = new Map<number, Point>();
    let mode: "pending" | "blink" | "split" | "pan" | "dismiss" = "pending";
    let hold = 0, onGrip = false, lastMove = 0, velocity = 0, startFraction = 0;
    let start: Point = { x: 0, y: 0 };
    let tap: (Point & { time: number }) | null = null;
    let distance = 0;
    const mid = { x: 0, y: 0 };
    const original = { ...view };
    const beginPinch = () => {
      const [one, two] = pointers.values();
      distance = Math.hypot(one.x - two.x, one.y - two.y);
      mid.x = (one.x + two.x - width) / 2;
      mid.y = (one.y + two.y - height) / 2;
      Object.assign(original, view);
    };
    const unblink = () => {
      fraction = startFraction;
      rule.style.opacity = handle.style.opacity = "";
      reveal(fraction);
    };
    const returnToCentre = (animate: boolean) => {
      root.style.transition = animate && !prefersReducedMotion() ? "transform 180ms ease-out, opacity 180ms ease-out" : "";
      root.style.transform = root.style.opacity = "";
    };
    const interrupt = () => {
      introduce = false;
      // A finger that catches the opening glide carries it on from exactly where it was.
      if (!visible || !rule.getAnimations().length) return;
      const at = rule.getBoundingClientRect().left;
      for (const node of moving) for (const animation of node.getAnimations()) animation.cancel();
      fraction = Math.max(0, Math.min(1, (at - (width - visible) / 2) / visible));
      reveal(fraction);
    };
    const down = (event: PointerEvent) => {
      if (event.button !== 0) return;
      root.setPointerCapture(event.pointerId);
      const point = { x: event.clientX, y: event.clientY };
      pointers.set(event.pointerId, point);
      if (pointers.size > 1) {
        window.clearTimeout(hold);
        if (mode === "blink") unblink();
        if (mode === "dismiss") returnToCentre(false);
        tap = null;
        mode = "pan";
        beginPinch();
        return;
      }
      interrupt();
      start = { ...point };
      startFraction = fraction;
      velocity = 0;
      lastMove = event.timeStamp;
      onGrip = event.target instanceof Node && handle.contains(event.target);
      mode = "pending";
      hold = window.setTimeout(() => {
        tap = null;
        mode = "blink";
        rule.style.opacity = handle.style.opacity = "0";
        // Remeasuring either picture must keep showing this side until the finger lifts.
        fraction = start.x < x ? 0 : 1;
        reveal(fraction);
      }, 360);
    };
    const move = (event: PointerEvent) => {
      const point = pointers.get(event.pointerId);
      if (!point) return;
      const dx = event.clientX - point.x, dy = event.clientY - point.y;
      point.x = event.clientX;
      point.y = event.clientY;
      if (pointers.size > 1) {
        const [one, two] = pointers.values();
        if (!distance) return beginPinch();
        // Work from the initial pinch, not two successive single-finger samples. Otherwise
        // clamping the first at an edge drifts the second away from its original column.
        Object.assign(view, original);
        zoomView(view, mid, original.s * Math.hypot(one.x - two.x, one.y - two.y) / distance);
        view.tx += (one.x + two.x - width) / 2 - mid.x;
        view.ty += (one.y + two.y - height) / 2 - mid.y;
        return apply();
      }
      const across = point.x - start.x, down = point.y - start.y;
      if (mode === "pending") {
        if (Math.hypot(across, down) <= TAP_SLOP_PX) return;
        window.clearTimeout(hold);
        tap = null;
        mode = view.s > 1 ? (onGrip ? "split" : "pan") : down > Math.abs(across) ? "dismiss" : "split";
        if (mode === "pan") {
          view.tx += across;
          view.ty += down;
          return apply();
        }
      }
      if (mode === "split") slide(startFraction + across / visible);
      if (mode === "pan") {
        view.tx += dx;
        view.ty += dy;
        apply();
      }
      if (mode === "dismiss") {
        const dt = event.timeStamp - lastMove;
        if (dt > 0) velocity = 0.5 * velocity + 0.5 * dy / dt;
        lastMove = event.timeStamp;
        root.style.transition = "";
        root.style.transform = `translate(${across}px, ${Math.max(0, down)}px)`;
        root.style.opacity = String(Math.max(0.15, 1 - down / DISMISS_FADE_PX));
      }
    };
    const up = (event: PointerEvent) => {
      if (!pointers.delete(event.pointerId)) return;
      window.clearTimeout(hold);
      if (pointers.size >= 2) return beginPinch();
      if (pointers.size) return;
      const cancelled = event.type === "pointercancel";
      const point = { x: event.clientX, y: event.clientY };
      if (mode === "blink") return unblink();
      if (mode === "dismiss") {
        if (!cancelled && dismissPicture(point.y - start.y, velocity, event.timeStamp - lastMove)) return close();
        return returnToCentre(true);
      }
      if (cancelled) return;
      if (mode === "split" && Math.min(fraction, 1 - fraction) * visible < 14) slide(Math.round(fraction), 150);
      if (mode !== "pending") return;
      if (tap && event.timeStamp - tap.time < DOUBLE_TAP_MS && Math.hypot(point.x - tap.x, point.y - tap.y) < 4 * TAP_SLOP_PX) {
        tap = null;
        zoomView(view, { x: point.x - width / 2, y: point.y - height / 2 }, view.s > 1 ? 1 : DOUBLE_TAP_SCALE);
        apply(true);
      } else tap = { ...point, time: event.timeStamp };
    };

    const events = new AbortController();
    const { signal } = events;
    root.addEventListener("pointerdown", down, { signal });
    root.addEventListener("pointermove", move, { signal });
    root.addEventListener("pointerup", up, { signal });
    root.addEventListener("pointercancel", up, { signal });
    root.addEventListener("contextmenu", (event) => event.preventDefault(), { signal });
    // As in ImageViewer, Chromium otherwise spends the next tap stopping a phantom scroll.
    root.addEventListener("touchmove", (event) => event.preventDefault(), { passive: false, signal });
    root.addEventListener("wheel", (event) => {
      event.preventDefault();
      interrupt();
      const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002));
      zoomView(view, { x: event.clientX - width / 2, y: event.clientY - height / 2 }, view.s * factor);
      apply();
    }, { passive: false, signal });
    handle.addEventListener("keydown", (event) => {
      if (event.key === "Home" || event.key === "End" || event.key.startsWith("Arrow")) interrupt();
      const now = Math.round(fraction * 100), by = event.shiftKey ? 10 : 1;
      switch (event.key) {
        case "Home": slide(0); break;
        case "End": slide(1); break;
        case "ArrowLeft": case "ArrowDown": slide((now - by) / 100); break;
        case "ArrowRight": case "ArrowUp": slide((now + by) / 100); break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
    }, { signal });
    return () => {
      events.abort();
      observer.disconnect();
      window.clearTimeout(hold);
      measure.current = null;
    };
  }, [grip]);

  return (
    <div ref={stage} data-testid="compare-stage" className="relative min-h-0 w-full flex-1 touch-none overflow-hidden bg-black select-none">
      <Side picture={after} side="after" plate={right} measure={measure} />
      <div ref={clip} className="absolute inset-0 overflow-hidden will-change-transform">
        <div ref={counter} className="absolute inset-0 bg-black will-change-transform">
          <Side picture={before} side="before" plate={left} measure={measure} />
        </div>
      </div>
      <span ref={first} className={`${LABEL} left-4`}>Before</span>
      <span ref={second} className={`${LABEL} right-4`}>After</span>
      <div ref={line} className="absolute inset-y-0 left-0 w-px bg-white shadow-[0_0_4px_#0009] will-change-transform" />
      <div
        ref={grip}
        role="slider"
        aria-label="Before image percentage"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={50}
        tabIndex={0}
        className="absolute top-1/2 left-0 grid size-11 min-h-[44px] min-w-[44px] -translate-x-1/2 -translate-y-1/2 cursor-ew-resize place-items-center rounded-full outline-none will-change-transform focus-visible:ring-2 focus-visible:ring-white"
      >
        <span className="grid size-9 place-items-center rounded-full bg-white text-black shadow-[0_1px_8px_#0005]">
          <ChevronsLeftRightIcon aria-hidden className="size-5" strokeWidth={1.75} />
        </span>
      </div>
    </div>
  );
}
