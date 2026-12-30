import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, JSX, ReactNode, RefObject } from "react";

import { Dialog, DialogPortal } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

import { prefersReducedMotion } from "../../platform/appearance";
import { isArriving } from "../../platform/arrival";
import { currentClick, track } from "../../platform/telemetry";
import {
  NOVA_BG_SCALE,
  NOVA_CONTENT_SHIFT,
  drawerTarget,
  novaDrawerTarget,
  novaSpringFrames,
  novaTapFrames,
  releaseVelocity,
  springFrames,
} from "./drawer-motion";

// A drawer that slides in from the left (the session switcher,
// min(85vw, 360px)) or the right (the workspace, wider), with the chat still
// visible beside it, so the drawer reads as a layer over this conversation,
// not another page of it. Given `push`, the drawer and that screen move as
// one, as in DeepSeek: the screen slides over by the drawer's width and
// shrinks to 95% under a faint veil while the drawer grows from 95% out of a
// 20% shade. Release physics follow
// DeepSeek's drawer (drawer-motion.ts): the finger's velocity seeds a
// near-critically-damped spring, a flick of 326px/s or more goes where it
// points and a slower drag commits past half the width. A gesture only
// claims the touch once it has moved 15px sideways and clearly more sideways
// than vertically, so vertical scrolling never fights it.
//
// Built on the same Base UI dialog as BottomSheet, so focus is contained,
// Escape and a scrim tap close it, and it is an Android back layer while open
// (components/ui/dialog.tsx). Opening it never focuses a field: the keyboard
// must not cover the list the user came for.
//
// The opening swipe (rightward for the left drawer, leftward for the right
// one) starts anywhere on the chat, not at the screen edge: under Android
// gesture navigation the system takes edge swipes as Back, so an edge strip
// never reached the WebView on the phone. A swipe that begins in something
// that can still scroll that way (scrollsAlong) belongs to it; the workspace
// pager therefore pages back until Agents, and only then closes the drawer.

const INTENT_PX = 15;
const FAIL_PX = 10;
// A predictive back swipe slides the panel this share of the way out before
// the commit finishes it, as a native drawer does.
const BACK_PREVIEW = 0.25;
// DeepSeek's push: how much the pushed screen shrinks and the drawer grows over the open, and how dark the
// drawer starts.
const PUSH_SCALE = 0.05;
const PANEL_SHADE = 0.2;

/** The drawer is `vw` of the window wide, up to `max` px. */
export interface PanelSize {
  vw: number;
  max: number;
}
const SWITCHER_SIZE: PanelSize = { vw: 0.85, max: 360 };

interface Gesture {
  kind: "open" | "close";
  startX: number;
  startY: number;
  claimed: boolean;
  samples: { x: number; t: number }[];
  /** Panel offset when the finger took hold (0 open, width closed, or wherever a spring was caught). */
  origin?: number;
  /** A swipe-open that showed the already-mounted popup in the DOM and has not told React yet. */
  deferred?: boolean;
}

// A horizontal swipe that starts inside something that can still scroll that
// way (a wide diff, a code block) belongs to the scroller, not the panel.
function scrollsAlong(target: EventTarget | null, stop: Element | null, towardStart: boolean): boolean {
  let el = target instanceof Element ? target : null;
  while (el && el !== stop && el !== document.body) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const overflow = getComputedStyle(el).overflowX;
      if (overflow === "auto" || overflow === "scroll") {
        if (towardStart ? el.scrollLeft > 0 : el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

export function SidePanel({
  open,
  onOpenChange,
  onClosed,
  label,
  swipeOpen,
  testId,
  side = "left",
  size = SWITCHER_SIZE,
  keepMounted = false,
  push,
  background,
  backgroundKey,
  variant = "drawer",
  expanded = false,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After the modal has released its hit target, including reduced-motion closes. */
  onClosed?: () => void;
  /** Accessible name of the panel. */
  label: string;
  /** Listen for a swipe across the chat (toward the drawer's own side's far edge) to open the drawer. */
  swipeOpen: boolean | (() => boolean);
  testId?: string;
  /** The edge it slides in from; a left drawer opens on a rightward swipe, a right one on a leftward swipe. */
  side?: "left" | "right";
  size?: PanelSize;
  /** Keep the content mounted while closed (hidden), so scroll positions and local state survive. */
  keepMounted?: boolean;
  /** A screen to slide and shrink with the drawer instead of leaving it still under a dark scrim. */
  push?: RefObject<HTMLElement | null>;
  /** A screen to scale in place behind a ChatGPT NovaSidebar frosted-glass overlay (e8a.java: 1 -> 0.95). */
  background?: RefObject<HTMLElement | null>;
  /** Only animate back to the same screen. A replacement owns the next frame. */
  backgroundKey?: string | null;
  /** "nova" ports ChatGPT 1.2026.328's NovaSidebar (m571/j7m1/c571): critically-damped k=440 spring, full-screen progressive blur, 150dp content glide + 8dp unblur. */
  variant?: "drawer" | "nova";
  /** Expand a NovaSidebar to full viewport width (ChatGPT's r871.Fullscreen anchor, e.g. while searching). */
  expanded?: boolean;
  children: ReactNode;
}): JSX.Element {
  const nova = variant === "nova";
  const popupRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const shadeRef = useRef<HTMLDivElement | null>(null);
  // Distance from the open position toward this side's edge, in px, while a
  // finger, a back swipe or a settling spring holds the panel off the class
  // list's rest position; null leaves it there. Written straight to the DOM by
  // `paint`, never through React state, so a busy main thread cannot make the
  // panel lag the finger.
  const motion = useRef<number | null>(null);
  const raf = useRef(0);
  // The settle animations (panel, scrim) while a spring runs; empty at rest.
  const flight = useRef<Animation[]>([]);
  // The open state the panel's position last followed. An `open` that differs
  // came from outside (menu button, scrim tap, Escape) and springs on its own.
  const shown = useRef(open);
  // A programmatic open whose popup has not mounted yet.
  const entering = useRef(false);
  // The commit that tells React where a release ended up, queued behind the
  // spring's first frame; `awaiting` is set while an open is still to land.
  const commit = useRef({ raf: 0, timer: 0 });
  const awaiting = useRef(false);
  const gesture = useRef<Gesture | null>(null);
  const openRef = useRef(open);
  const swipeRef = useRef(swipeOpen);
  const onOpenChangeRef = useRef(onOpenChange);
  useEffect(() => {
    openRef.current = open;
    swipeRef.current = swipeOpen;
    onOpenChangeRef.current = onOpenChange;
  });

  const width = useCallback(
    () => (nova ? Math.max(1, Math.min(window.innerWidth, 320)) : Math.max(1, Math.min(window.innerWidth * size.vw, size.max))),
    [nova, size.vw, size.max],
  );
  const sign = side === "left" ? -1 : 1;

  // The pushed screen's styles at open fraction `p` (0 closed, 1 open). Inline
  // and not a class because a transform makes the screen the containing block
  // for its fixed chrome; it must exist only while the drawer is out.
  const pushAt = useCallback((p: number): Keyframe => ({
    translate: `${-sign * p * width()}px 0`,
    scale: String(1 - PUSH_SCALE * p),
  }), [sign, width]);

  // ChatGPT NovaSidebar content transform at open fraction `p` (j7m1.java nur0 + our0.java):
  // glides across min(w, 150px) while fading 0 -> 1. Kept strictly to GPU-composited
  // properties (translate + opacity; no per-frame filter blur) so opening stays locked at 60/120fps.
  const novaPanelAt = useCallback((p: number, w: number): Keyframe => {
    const clamped = Math.min(1, Math.max(0, p));
    const shift = Math.min(w, NOVA_CONTENT_SHIFT) * (1 - clamped);
    return {
      translate: `${sign * shift}px 0`,
      opacity: String(clamped),
    };
  }, [sign]);

  // Apply `motion` to the panel and scrim; null clears the inline motion so the
  // class list's rest position owns it again.
  const paint = useCallback(() => {
    raf.current = 0;
    const m = motion.current;
    const w = width();
    const p = m === null ? (shown.current ? 1 : 0) : Math.min(1, Math.max(0, 1 - m / w));
    const panel = popupRef.current?.style;
    if (panel) {
      if (nova) {
        if (m === null) {
          panel.translate = "";
          panel.opacity = "";
        } else {
          const shift = Math.min(w, NOVA_CONTENT_SHIFT) * (1 - p);
          panel.translate = `${sign * shift}px 0`;
          panel.opacity = String(p);
        }
        panel.scale = "";
      } else {
        panel.translate = m === null ? "" : `${sign * m}px 0`;
        panel.scale = m === null || !push ? "" : String(1 - PUSH_SCALE * (1 - Math.min(1, p)));
      }
    }
    const scrim = backdropRef.current?.style;
    if (scrim) scrim.opacity = m === null ? "" : String(p);
    const shade = shadeRef.current?.style;
    if (shade) shade.opacity = String(PANEL_SHADE * (1 - Math.min(1, p)));
    const screen = push?.current?.style;
    if (screen) {
      const at = pushAt(p);
      screen.translate = p > 0 ? String(at.translate) : "";
      screen.scale = p > 0 ? String(at.scale) : "";
      // Only promote the full transcript tree to its own GPU layer while moving;
      // keeping will-change pinned while a drawer rests open holds a huge texture.
      screen.willChange = m !== null || flight.current.length > 0 ? "translate, scale" : "";
    }
    // ChatGPT NovaSidebar (c571.f + e8a.java case 12): background screen scales
    // in place 1 -> 0.95 on the GPU compositor while `.nova-scrim` handles the
    // frosted backdrop blur — avoiding a second per-frame filter pass over the transcript.
    const bg = background?.current?.style;
    if (bg) {
      bg.scale = p > 0 ? String(1 - NOVA_BG_SCALE * p) : "";
      bg.willChange = m !== null || flight.current.length > 0 ? "scale" : "";
    }
  }, [sign, width, push, pushAt, background, nova]);

  const stop = useCallback(() => {
    for (const animation of flight.current) animation.cancel();
    flight.current = [];
  }, []);

  // Hand the panel back to the class list's rest position.
  const rest = useCallback(() => {
    stop();
    motion.current = null;
    paint();
  }, [stop, paint]);

  // Base UI renders a closed keepMounted popup `hidden`. A swipe shows and
  // hides it here, in the DOM: opening through React cost a 60-75ms task
  // inside the claiming touchmove (traced, 4x CPU), during which the panel
  // could not follow the finger. React's `hidden` prop does not change while
  // this runs, so nothing re-hides it.
  const reveal = useCallback((show: boolean) => {
    if (popupRef.current) popupRef.current.hidden = !show;
    if (backdropRef.current) backdropRef.current.hidden = !show;
  }, []);

  const cancelCommit = useCallback(() => {
    cancelAnimationFrame(commit.current.raf);
    window.clearTimeout(commit.current.timer);
    commit.current = { raf: 0, timer: 0 };
    awaiting.current = false;
  }, []);

  // Commit React state only after the compositor has the spring's first
  // frame (a frame, then a task), so the commit's render cost lands while the
  // panel is already moving instead of delaying its start.
  const commitLater = useCallback((next: boolean) => {
    cancelCommit();
    awaiting.current = next;
    commit.current.raf = requestAnimationFrame(() => {
      commit.current.timer = window.setTimeout(() => {
        commit.current = { raf: 0, timer: 0 };
        awaiting.current = false;
        onOpenChangeRef.current(next);
      }, 0);
    });
  }, [cancelCommit]);

  // Where the panel is now: while a spring runs its value lives on the
  // compositor, so ask the style engine; otherwise the last painted offset, or
  // `rest` when nothing has moved it.
  const position = useCallback((rest: number) => {
    const popup = popupRef.current;
    if (popup && flight.current.length) {
      const tx = Math.abs(parseFloat(getComputedStyle(popup).translate)) || 0;
      if (nova) {
        const w = width();
        const shift = Math.max(1, Math.min(w, NOVA_CONTENT_SHIFT));
        return Math.min(w, (tx / shift) * w);
      }
      return tx;
    }
    return motion.current ?? rest;
  }, [nova, width]);

  // Spring to `to` (0 open, width closed) from wherever the panel is, seeded
  // with `velocity` (px/ms toward closed) so a flick carries on without a stall.
  // A Web Animation over pre-sampled spring frames, not a rAF loop: Base UI
  // already holds an exiting popup mounted until its animations finish, the
  // compositor keeps it smooth while a list mounts, and the panel and scrim
  // frames come from the one sampled position. The animations fill forwards so
  // the panel never flickers back to its inline value between the last frame
  // and `onfinish`, which then hands it to the class list's rest position.
  // `enter` is a swipe-open still waiting for React to open (it holds the open
  // position until it has); `abort` is one that fell back closed, so the popup
  // is hidden again at the end and React never hears of it.
  const settle = useCallback((to: number, velocity = 0, mode: "plain" | "enter" | "abort" | "tap" = "plain") => {
    cancelAnimationFrame(raf.current);
    raf.current = 0;
    shown.current = to === 0;
    const from = position(to === 0 ? width() : 0);
    stop();
    const popup = popupRef.current;
    // Out of sight an animation stands still, and would play when somebody comes back to the page.
    const still = document.visibilityState === "hidden" || isArriving() || prefersReducedMotion();
    if (!popup || typeof popup.animate !== "function" || still || Math.abs(from - to) < 0.5) {
      // Closing keeps the inline position until the dialog reports it closed,
      // so the panel does not flash open before the state change lands.
      motion.current = mode === "enter" ? 0 : mode === "abort" || to === 0 ? null : to;
      paint();
      if (mode === "abort") reveal(false);
      return;
    }
    motion.current = from;
    paint();
    // Base UI keeps the modal hit target until its last animation finishes.
    // After choosing a session, the near-invisible spring tail intercepted
    // composer taps for 460ms on Android. A tap has no velocity to preserve;
    // drags, interrupted swipes and predictive Back still get their spring.
    // In either direction a tap has no release velocity. Waiting for the
    // opening spring's tail cost more than reading a short result.
    const frames = nova && mode === "tap" && (side === "left" || to !== 0) ? novaTapFrames(from, to)
      : nova ? novaSpringFrames(from, to, velocity) : springFrames(from, to, velocity);
    const total = frames[frames.length - 1].ms;
    const w = width();
    const play = (el: HTMLElement | null | undefined, at: (x: number, isLast: boolean) => Keyframe) =>
      el?.animate(frames.map((f, idx) => ({ ...at(f.x, idx === frames.length - 1), offset: f.ms / total })), { duration: total, easing: "linear", fill: "forwards" });
    const frac = (x: number) => 1 - x / w;
    const animations = [
      play(popup, (x) =>
        nova
          ? novaPanelAt(frac(x), w)
          : {
              translate: `${sign * x}px 0`,
              ...(push ? { scale: String(1 - PUSH_SCALE * (1 - Math.min(1, frac(x)))) } : {}),
            },
      ),
      play(backdropRef.current, (x) => ({ opacity: Math.min(1, Math.max(0, frac(x))) })),
      play(shadeRef.current, (x) => ({ opacity: PANEL_SHADE * Math.min(1, Math.max(0, 1 - frac(x))) })),
      play(push?.current, (x) => pushAt(Math.max(0, frac(x)))),
      play(background?.current, (x) => {
        const clamped = Math.min(1, Math.max(0, frac(x)));
        return {
          scale: String(1 - NOVA_BG_SCALE * clamped),
        };
      }),
    ].filter((animation): animation is Animation => !!animation);
    flight.current = animations;
    animations[0].onfinish = () => {
      if (flight.current !== animations) return;
      // The held end frame is the open position; onOpenChangeComplete lets go.
      if (mode === "enter" && awaiting.current) return;
      rest();
      if (mode === "abort") reveal(false);
    };
  }, [side, paint, position, stop, rest, reveal, sign, width, push, pushAt, background, nova, novaPanelAt]);

  const previousKey = useRef(backgroundKey);
  useLayoutEffect(() => {
    const replaced = previousKey.current !== backgroundKey;
    previousKey.current = backgroundKey;
    if (open === shown.current) return;
    track("drawer", () => {
      const tap = currentClick();
      return { side, action: open ? "open" : "close", open, method: tap === undefined ? "other" : "click", tap };
    });
    if (!open && replaced) {
      // Also release the scale on the screen when a tap interrupts the
      // opening spring. Base UI still owns hiding the modal and its focus.
      shown.current = false;
      rest();
    } else if (popupRef.current) settle(open ? 0 : width(), 0, "tap");
    else {
      shown.current = open;
      entering.current = open;
    }
  }, [open, backgroundKey, rest, settle, side, width]);

  useEffect(() => () => {
    stop();
    cancelCommit();
    cancelAnimationFrame(raf.current);
  }, [stop, cancelCommit]);

  useEffect(() => {
    // The left drawer closes toward negative x, the right one toward positive.
    const closeSign = side === "left" ? -1 : 1;

    // Move/end are heard on the touch's own target, not the document: touch
    // events keep targeting the node the finger first landed on, and once that
    // node leaves the DOM (a live turn re-rendering the row under the finger)
    // they no longer bubble to the document. Listening there froze the
    // drawer part-way open with no touchend to settle it.
    let target: EventTarget | null = null;
    const release = () => {
      if (!target) return;
      target.removeEventListener("touchmove", onMove as EventListener);
      target.removeEventListener("touchend", onEnd);
      target.removeEventListener("touchcancel", onEnd);
      target = null;
    };
    const begin = (g: Gesture, node: EventTarget | null) => {
      g.samples.push({ x: g.startX, t: performance.now() });
      gesture.current = g;
      target = node;
      node?.addEventListener("touchmove", onMove as EventListener, { passive: true });
      node?.addEventListener("touchend", onEnd, { passive: true });
      node?.addEventListener("touchcancel", onEnd, { passive: true });
    };

    const onStart = (event: TouchEvent) => {
      // A claimed drag that never heard its end still owes the panel a resting place.
      if (gesture.current?.claimed) onEnd();
      gesture.current = null;
      release();
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (openRef.current) {
        const hitPanel = popupRef.current?.contains(event.target as Node);
        const hitNovaBackdrop = nova && backdropRef.current?.contains(event.target as Node);
        if (!hitPanel && !hitNovaBackdrop) return;
        begin({ kind: "close", startX: touch.clientX, startY: touch.clientY, claimed: false, samples: [] }, event.target);
        return;
      }
      const allowed = swipeRef.current;
      if (!(typeof allowed === "function" ? allowed() : allowed)) return;
      // A sheet over the chat owns every touch until it closes.
      if (document.documentElement.dataset.sheetOpen) return;
      // Typing, selecting text and opted-out surfaces keep their own drags.
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [data-swipe-ignore]")) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      begin({ kind: "open", startX: touch.clientX, startY: touch.clientY, claimed: false, samples: [] }, event.target);
    };

    function onMove(event: TouchEvent) {
      const g = gesture.current;
      const touch = event.touches[0];
      if (!g || !touch) return;
      const now = performance.now();
      g.samples.push({ x: touch.clientX, t: now });
      while (g.samples.length > 2 && g.samples[0].t < now - 100) g.samples.shift();
      const dx = touch.clientX - g.startX;
      const dy = touch.clientY - g.startY;
      // Positive when moving the way this gesture wants to go.
      const along = g.kind === "close" ? dx * closeSign : -dx * closeSign;
      if (!g.claimed) {
        if (along <= -FAIL_PX || (Math.abs(dy) > FAIL_PX && Math.abs(dy) > Math.abs(dx))) {
          gesture.current = null;
          return;
        }
        // Opening starts mid-chat, beside scrolling text: demand a clearly
        // horizontal swipe, not just a diagonal one that leans sideways.
        const ratio = g.kind === "open" ? 1.5 : 1;
        if (along < INTENT_PX || Math.abs(dx) <= Math.abs(dy) * ratio) return;
        // A finger moving right scrolls content toward its start.
        if (scrollsAlong(event.target, g.kind === "close" ? popupRef.current : null, dx > 0)) {
          gesture.current = null;
          return;
        }
        g.claimed = true;
        cancelCommit();
        // Grabbing a panel mid-spring carries on from where it is, not from rest.
        const grabbed = flight.current.length ? position(0) : null;
        stop();
        g.origin = grabbed ?? (g.kind === "close" ? 0 : width());
        if (g.kind === "open") {
          // The keyboard goes now, while the drawer covers the resize, not mid-spring when the panel takes focus.
          const focused = document.activeElement;
          if (focused instanceof HTMLElement && focused.matches("input, textarea, [contenteditable='true']")) focused.blur();
          motion.current = g.origin;
          paint();
          if (popupRef.current) {
            // Mounted already (keepMounted): show it and drive it in the DOM;
            // React hears of the open on release.
            g.deferred = true;
            reveal(true);
          } else {
            // Not mounted yet: it mounts on this open and its ref callback paints the offset.
            shown.current = true;
            onOpenChangeRef.current(true);
          }
        }
      }
      const travelled = Math.min(width(), Math.max(0, along - INTENT_PX));
      // One DOM write per frame, not one React render per touchmove.
      motion.current = Math.min(width(), Math.max(0, (g.origin ?? 0) + (g.kind === "close" ? travelled : -travelled)));
      if (!raf.current) raf.current = requestAnimationFrame(paint);
    }

    function onEnd() {
      const g = gesture.current;
      gesture.current = null;
      release();
      if (!g?.claimed) return;
      // Panel offset grows toward closed, which is closeSign along x.
      const velocity = releaseVelocity(g.samples, performance.now()) * closeSign;
      const to = (nova ? novaDrawerTarget : drawerTarget)(motion.current ?? 0, width(), velocity);
      // A claimed drag can spring back without ever changing React state.
      track("drawer", { side, action: g.kind, open: to === 0, method: "swipe" });
      if (g.deferred) {
        if (to === 0) {
          settle(0, velocity, "enter");
          commitLater(true);
        } else settle(width(), velocity, "abort");
        return;
      }
      settle(to, velocity);
      if (to !== 0) commitLater(false);
    }

    document.addEventListener("touchstart", onStart, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onStart);
      release();
    };
  }, [settle, width, side, paint, position, stop, reveal, cancelCommit, commitLater, nova]);

  const back = {
    onProgress: (progress: number) => {
      cancelAnimationFrame(raf.current);
      stop();
      motion.current = progress * BACK_PREVIEW * width();
      paint();
    },
    onCancel: () => {
      track("drawer", { side, action: "close", open: true, method: "back" });
      settle(0);
    },
    // The dialog closes itself right after this; leave from the preview.
    onCommit: () => {
      track("drawer", { side, action: "close", open: false, method: "back" });
      settle(width());
    },
  };

  // The spring can overshoot the open position by a sub-pixel; a
  // background-coloured shadow on the SCREEN-EDGE side fills the gap that
  // would open there. (It once sat on the inner side, where it drew a 24px
  // dark band between the chat and the panel.) No hairline ring: the panel
  // is set apart by its shadow and rounded edge, not a border.
  const bleed = `${sign * 24}px 0 0 0 var(--color-${side === "left" ? "surface-1" : "background"})`;
  const panelStyle: CSSProperties = nova
    ? {
        width: "100vw",
      }
    : {
        width: `min(${size.vw * 100}vw, ${size.max}px)`,
        // Pushing, the screen abuts the panel and the veil sets it apart; a shadow would only smudge its edge.
        boxShadow: push ? bleed : `0 0 48px -8px oklch(0 0 0 / 0.6), ${bleed}`,
      };

  const setPopup = useCallback((node: HTMLDivElement | null) => {
    popupRef.current = node;
    if (!node) return;
    // A programmatic open of a popup that mounts late springs in from closed.
    if (entering.current) {
      entering.current = false;
      settle(0, 0, "tap");
    } else paint();
  }, [paint, settle]);
  const setBackdrop = useCallback((node: HTMLDivElement | null) => {
    backdropRef.current = node;
    if (node) paint();
  }, [paint]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => onOpenChange(next)}
      onOpenChangeComplete={(next) => {
        if (!next) {
          // Catching the closing spring cancels it. Base UI then finishes
          // that close, writing `hidden` as this callback returns. Leave the
          // new drag in charge and show it again before the next paint.
          if (gesture.current?.deferred || awaiting.current) queueMicrotask(() => reveal(true));
          else rest();
          onClosed?.();
        } else if (!gesture.current?.claimed && flight.current.every((a) => a.playState === "finished")) {
          // A swipe-open held the open position until React caught up.
          rest();
        }
      }}
      back={back}
    >
      <DialogPortal keepMounted={keepMounted}>
        {/* A lighter scrim than a sheet's: the chat beside a drawer is the
            context it was opened from and must stay readable, not go black. */}
        {/* will-change: the scrim and panel get compositor layers of their own. Without them every drag
            frame repainted the whole transcript under the drawer (a 390x3727 paint per frame, traced). */}
        <DialogPrimitive.Backdrop
          className={cn(
            "fixed inset-0 z-overlay will-change-[opacity] data-starting-style:opacity-0 data-ending-style:opacity-0",
            // NovaSidebar: full-screen 40% frosted wash + progressive blur; pushing: DeepSeek veil; overlay: soft scrim.
            nova ? "nova-scrim" : push ? "bg-foreground/[0.06]" : "glass-scrim",
          )}
          ref={setBackdrop}
        />
        <DialogPrimitive.Popup
          ref={setPopup}
          aria-label={label}
          data-testid={testId}
          data-variant={variant}
          initialFocus={popupRef}
          tabIndex={-1}
          className={cn(
            "fixed inset-y-0 z-overlay flex flex-col overflow-hidden [contain:layout_paint] outline-none touch-pan-y",
            nova
              ? "inset-x-0 bg-transparent pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] will-change-[translate,opacity] data-starting-style:-translate-x-[150px] data-starting-style:opacity-0 data-ending-style:-translate-x-[150px] data-ending-style:opacity-0"
              : cn(
                  "will-change-[translate,scale] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]",
                  side === "left" ? "glass-drawer" : "bg-background",
                  side === "left"
                    ? cn("left-0 pl-[env(safe-area-inset-left)] data-starting-style:-translate-x-full data-ending-style:-translate-x-full", push ? "border-r border-hairline" : "rounded-r-[24px] border-r border-border-subtle")
                    : cn("right-0 pr-[env(safe-area-inset-right)] data-starting-style:translate-x-full data-ending-style:translate-x-full", push ? "border-l border-hairline" : "rounded-l-xl"),
                ),
          )}
          style={panelStyle}
        >
          {children}
          {push && !nova && <div ref={shadeRef} aria-hidden className="pointer-events-none absolute inset-0 bg-black opacity-0 will-change-[opacity]" />}
        </DialogPrimitive.Popup>
      </DialogPortal>
    </Dialog>
  );
}
