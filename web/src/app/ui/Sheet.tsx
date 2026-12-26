"use client";

import * as React from "react";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { ArrowLeftIcon, InboxIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { prefersReducedMotion } from "@/platform/appearance";
import { SETTLE, springFrames, springKeyframes } from "./motion";
import { EmptyState } from "@/app/ui/EmptyState";
import { Notice } from "@/app/ui/Notice";
import { SearchField } from "@/app/ui/SearchField";
import { SheetClosingContext } from "./sheet-closing";
import { ScreenActivityContext } from "../nav/screen-activity";

// BottomSheet — single unified sheet shell
// Shape: bottom-anchored, rounded-t-xl, full width, height fits its content up
//  to 88dvh (a two-row sheet is two rows tall, not a third of the screen),
//  unless a report reserves that height while its rows arrive (data-sheet-fill).
//  Refined grab handle centred at top, safe-area bottom padding. A notice
//  takes from a sheet that tall: its Close and actions were under the notice.
// Header: title left (text-ui/500: the sheet's rows are the content, not its
//  name), optional purpose subtitle below it, single 20px close on the right.
//  The row is items-start and the title sits in a 44 px line box, so the X is
//  level with the title whether or not a subtitle exists.
// Body: a plain overflow container with px-4; rows via `ui/Row` in callers.
// Footer: optional sticky bottom area with safe-area; lay actions out with
//  `SheetFooter`.
// Dismissal: scrim tap (Dialog) + handle/header swipe down + velocity flick —
//   scrim fades in sync with panel so sheet never floats over undimmed page.
// Stacking: scrim z-overlay, panel z-sheet — panel must stay above scrim.
//
// Motion: enter `sheet-in` over --dur-panel on --ease-sheet, a spring that
//   overshoots ~3% (a solid shadow below the sheet fills the gap the lift
//   opens); exit `sheet-out 240ms` on --ease-smooth (no bounce on the way
//   out). Scrim `scrim-in`/`scrim-out` on the same timings so
//   scrim and panel finish together. Keyframes live in styles.css; the global
//   prefers-reduced-motion rule neutralises their durations.
//  - Drag: distance OR velocity closes; rubber-band past 64 px; snap-back
//    springs with the same curve instead of teleporting; hit zone is the whole
//    header+handle (≥44 px), plus the scroll viewport when at scrollTop 0.

export function captureSheetOpener(): HTMLElement | null {
  const active = document.activeElement as HTMLElement | null;
  // A menu closes when its sheet opens, removing the focused item.
  // Base UI labels the menu with the surviving trigger's id.
  const menu = active?.closest('[role="menu"]');
  const triggerId = menu?.getAttribute("aria-labelledby");
  return (triggerId ? document.getElementById(triggerId) : null) ?? active;
}

export type BottomSheetProps = {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  /**
   * Optional subtitle naming WHICH session/place the sheet acts on (a project
   * name, a folder). Never a raw id, never a restatement of the title. When
   * omitted no description node is rendered (A11Y-12).
   */
  description?: string;
  /** Optional extra actions rendered immediately left of the close affordance (e.g. Copy/Download). */
  headerActions?: React.ReactNode;
  /** Optional control rendered left of the title (e.g. a back button). */
  leading?: React.ReactNode;
  /** Optional non-scrolling sub-header anchored below the main header (e.g. breadcrumbs). */
  subHeader?: React.ReactNode;
  /** Main scrollable body. */
  children: React.ReactNode;
  /** Optional sticky footer (e.g. primary CTA). Safe-area padding is applied automatically. */
  footer?: React.ReactNode;
  /** Optional data-testid forwarded to DialogContent */
  testId?: string;
  /** Explicit focus ownership for sheets replaced during lazy loading. */
  returnFocus?: () => HTMLElement | false;
  /**
   * Drop the header X when the footer already holds every exit (ConfirmSheet:
   * Cancel + confirm). Scrim tap, swipe, Escape and Back still close it.
   */
  hideClose?: boolean;
  /** A result or catalogue whose rows are discarded at close. Editors and confirmations must release their state immediately. */
  keepRowsOnExit?: boolean;
};

// Drag constants
const DISTANCE_THRESHOLD = 96;
const VELOCITY_THRESHOLD = 0.45; // px/ms over last ~80 ms
const DRAG_CLAIM_PX = 6;
// How far a predictive back swipe lowers the sheet at full progress.
const BACK_PREVIEW_MAX = 96;

export function BottomSheet(props: BottomSheetProps) {
  // A conversation has sheets for history, skills, confirmations and more.
  // None needs a Base UI dialog, drag listeners or focus state until opened.
  // Keep the instance after that so it owns its exit and focus restoration.
  const [visited, setVisited] = React.useState(props.open);
  if (!visited) {
    if (!props.open) return null;
    setVisited(true);
  }
  return <SheetVisit {...props} />;
}

// Usage drops its result and Model drops its catalogue on close. Let the
// popup animate and restore focus, but leave what it last showed in place
// until its portal unmounts. A reopen takes new contents straight away.
// Decide from the last OPEN render. Escape can turn an editor back into a
// preview in the same update that closes it. Never hold the editor's controls.
type SheetPhase = "live" | "keep" | "closing";
const SheetContents = React.memo(function SheetContents({ children }: {
  phase: SheetPhase;
  children: React.ReactNode;
}) {
  return children;
}, (previous, next) => previous.phase === "keep" && next.phase === "closing");

// Inert stops user input, but not a stale control's click() or requestSubmit().
// Stop those before they reach a callback captured while this visit was open.
function blockAction(event: React.SyntheticEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function SheetPanel({ phase, children, ...popup }: React.ComponentPropsWithRef<typeof DialogPrimitive.Popup> & { phase: SheetPhase }) {
  return (
    <DialogPrimitive.Popup {...popup}>
      <SheetClosingContext value={phase === "closing"}>
        <SheetContents phase={phase}>{children}</SheetContents>
      </SheetClosingContext>
    </DialogPrimitive.Popup>
  );
}

function SheetVisit({
  open: requestedOpen,
  onOpenChange: requestedOpenChange,
  title,
  description,
  headerActions,
  leading,
  subHeader,
  children,
  footer,
  testId,
  returnFocus,
  hideClose = false,
  keepRowsOnExit = false,
}: BottomSheetProps) {
  const active = React.useContext(ScreenActivityContext);
  const open = requestedOpen && active;
  // A page underneath another settings page is suspended, not closing. Its portal is already hidden and inert,
  // and the visit (including a confirmation still in progress) belongs to that page until its owner closes it.
  const closing = !requestedOpen;
  const onOpenChange = React.useCallback((next: boolean) => {
    if (active) requestedOpenChange(next);
  }, [active, requestedOpenChange]);
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const closeBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const visitOpenRef = React.useRef(false);
  const lastFocusRef = React.useRef<HTMLElement | null>(null);
  const resumeFocusRef = React.useRef<HTMLElement | null>(null);
  React.useLayoutEffect(() => {
    if (!requestedOpen) {
      lastFocusRef.current = null;
      resumeFocusRef.current = null;
    } else if (!active) {
      // The portal is hidden before layout effects run; a browser may already
      // have blurred it. Remember focus from events, not only activeElement.
      resumeFocusRef.current = lastFocusRef.current;
    }
  }, [active, requestedOpen]);

  // Drag state — kept strictly in refs + DOM attributes so finger tracking
  // never triggers a React re-render of the sheet or its list.
  const startXRef = React.useRef<number | null>(null);
  const startYRef = React.useRef<number | null>(null);
  const dragOriginYRef = React.useRef<number | null>(null);
  const historyRef = React.useRef<Array<{ y: number; t: number }>>([]);
  const draggingRef = React.useRef(false);
  const armedModeRef = React.useRef<"none" | "header" | "scroll">("none");
  const dismissArmedRef = React.useRef(false);
  const suppressClickUntilRef = React.useRef(0);
  // The finger-follow path never touches React state: moves write the panel's
  // transform and the scrim's opacity straight to the DOM, one write per frame.
  const dragYRef = React.useRef(0);
  const rafRef = React.useRef(0);
  const settleTimerRef = React.useRef<number | undefined>(undefined);
  // The settle runs as a WAAPI spring so it can start at the finger's release
  // velocity; anything that takes the panel back (a new drag, a close) cancels
  // it, or `fill: forwards` would overrule the inline transform.
  const settleAnimationsRef = React.useRef<Animation[]>([]);
  const backdropRef = React.useRef<HTMLDivElement | null>(null);
  const setDraggingAttr = React.useCallback((dragging: boolean) => {
    const panel = panelRef.current;
    if (!panel) return;
    if (dragging) panel.dataset.dragging = "true";
    else delete panel.dataset.dragging;
  }, []);
  const stopSettle = React.useCallback(() => {
    for (const animation of settleAnimationsRef.current) animation.cancel();
    settleAnimationsRef.current = [];
  }, []);
  const finishEnterAnimations = React.useCallback(() => {
    // Finish any still-running `sheet-in`/`scrim-in` CSS animation so inline
    // transform/opacity takes immediate 1:1 control without re-triggering entry.
    for (const node of [panelRef.current, backdropRef.current]) {
      if (!node || typeof node.getAnimations !== "function") continue;
      for (const anim of node.getAnimations()) {
        if (!settleAnimationsRef.current.includes(anim) && anim.playState === "running") {
          try {
            anim.finish();
          } catch {
            // Ignore animations without a finite end time.
          }
        }
      }
    }
  }, []);
  const panelHeight = React.useCallback(
    () => Math.max(240, panelRef.current?.getBoundingClientRect().height || 420),
    [],
  );
  const paint = React.useCallback(() => {
    rafRef.current = 0;
    stopSettle();
    const y = dragYRef.current;
    const p = panelRef.current?.style;
    if (p) {
      p.transition = "none";
      p.transform = y > 0 ? `translate3d(0, ${y}px, 0)` : "";
      p.willChange = y > 0 ? "transform" : "";
    }
    // The scrim fades proportionally as the sheet glides down under the finger.
    const s = backdropRef.current?.style;
    if (s) {
      s.transition = "none";
      s.opacity = y > 0 ? String(Math.max(0.12, 1 - y / panelHeight())) : "";
    }
  }, [panelHeight, stopSettle]);
  const queuePaint = React.useCallback(() => {
    if (!rafRef.current) rafRef.current = requestAnimationFrame(paint);
  }, [paint]);
  const clearInline = React.useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
    window.clearTimeout(settleTimerRef.current);
    stopSettle();
    dragYRef.current = 0;
    setDraggingAttr(false);
    const p = panelRef.current?.style;
    if (p) {
      p.transform = "";
      p.transition = "";
      p.willChange = "";
    }
    const s = backdropRef.current?.style;
    if (s) {
      s.opacity = "";
      s.transition = "";
    }
  }, [setDraggingAttr, stopSettle]);
  React.useEffect(() => clearInline, [clearInline]);
  // Where the exit animation starts. A flick-to-dismiss used to reset the drag
  // to 0 and then play the exit from the resting position, so the sheet
  // jumped back up under the finger before falling away. The exit keyframe
  // reads `--sheet-from`; it is only cleared when the sheet next opens.
  const [closeFrom, setCloseFrom] = React.useState(0);
  // Content scrolled under the title gets a hairline edge, so rows never look
  // sliced flat against the header.
  const [scrolled, setScrolled] = React.useState(false);

  // INVARIANT: focus must return to the element that opened the sheet (A11Y-09).
  // Base UI restores focus automatically when initialFocus is not forced to the
  // panel. We store the trigger on open and restore on close after the exit
  // animation so keyboard users do not land on the Back button. A later focus
  // owner supersedes that fallback; an outgoing sheet must never reclaim focus.
  React.useEffect(() => {
    let cancelRestore: (() => void) | undefined;
    // An explicit owner delegates restoration to Base UI, without a competing
    // delayed focus timer from the outgoing loading/error shell.
    if (open) {
      setCloseFrom(0);
      setScrolled((scrollRef.current?.scrollTop ?? 0) > 0);
      if (!visitOpenRef.current) {
        const focused = document.activeElement as HTMLElement | null;
        // Don't capture focus that is already inside the dialog portal.
        triggerRef.current = !returnFocus && focused && !focused.closest("[data-slot='dialog-portal']")
          ? focused : null;
      }
      visitOpenRef.current = true;
    } else {
      const t = triggerRef.current;
      const panel = panelRef.current;
      const ownsFocus = (active: Node | null = document.activeElement) => {
        return !active || active === document.body || active === t || !!panel?.contains(active);
      };
      if (active && !returnFocus && t?.isConnected && ownsFocus()) {
        // Delay until after the exit, but relinquish ownership permanently if
        // another control takes focus, even if it blurs before the timer fires.
        const onFocus = (event: FocusEvent) => {
          // Capture the new owner even if its handler blurs synchronously or
          // stops bubbling before document.activeElement can be inspected.
          if (event.target instanceof Node && !ownsFocus(event.target)) cancelRestore?.();
        };
        const timer = window.setTimeout(() => {
          cancelRestore?.();
          if (!t.isConnected || !ownsFocus()
            || Number(document.documentElement.dataset.sheetOpen ?? 0) > 0) return;
          try {
            t.focus();
          } catch {
            // An opener can become unfocusable during the exit.
          }
        }, 260);
        cancelRestore = () => {
          window.clearTimeout(timer);
          document.removeEventListener("focusin", onFocus, true);
          window.removeEventListener("popstate", cancelRestore!);
          window.removeEventListener("hashchange", cancelRestore!);
        };
        document.addEventListener("focusin", onFocus, true);
        window.addEventListener("popstate", cancelRestore);
        window.addEventListener("hashchange", cancelRestore);
      }
      if (!requestedOpen) {
        triggerRef.current = null;
        visitOpenRef.current = false;
      }
      // also reset any drag state when the sheet closes externally
      draggingRef.current = false;
      startXRef.current = null;
      startYRef.current = null;
      dragOriginYRef.current = null;
      historyRef.current = [];
      armedModeRef.current = "none";
      dismissArmedRef.current = false;
      clearInline();
    }
    // Reopen, owner replacement and session unmount invalidate this visit.
    return () => cancelRestore?.();
  }, [active, open, requestedOpen, returnFocus, clearInline]);

  // `html[data-sheet-open]` counts open sheets. Focus restoration above reads
  // it so an outgoing sheet never steals focus from a successor sheet, and
  // styles can key off it. A count, not a boolean: sheets open over sheets.
  React.useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    root.dataset.sheetOpen = String(Number(root.dataset.sheetOpen ?? 0) + 1);
    return () => {
      const left = Number(root.dataset.sheetOpen ?? 1) - 1;
      if (left <= 0) delete root.dataset.sheetOpen;
      else root.dataset.sheetOpen = String(left);
    };
  }, [open]);

  const resetDrag = React.useCallback(() => {
    draggingRef.current = false;
    startXRef.current = null;
    startYRef.current = null;
    dragOriginYRef.current = null;
    historyRef.current = [];
    armedModeRef.current = "none";
    dismissArmedRef.current = false;
    clearInline();
  }, [clearInline]);

  // Snap back with the shared spring — do not teleport (MOTION-04). It starts
  // at the finger's release velocity, so letting go of a fast drag continues
  // the motion instead of stopping dead for a frame the way a CSS transition
  // starting at velocity 0 does.
  const snapBack = React.useCallback((velocity = 0) => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
    window.clearTimeout(settleTimerRef.current);
    stopSettle();
    const from = dragYRef.current;
    dragYRef.current = 0;
    const panel = panelRef.current;
    if (!panel || typeof panel.animate !== "function" || prefersReducedMotion() || Math.abs(from) < 0.5) {
      resetDrag();
      return;
    }
    const h = panelHeight();
    const dim = (y: number) => Math.max(0.12, 1 - y / h);
    const frames = springFrames(from, 0, velocity, SETTLE);
    const move = springKeyframes(frames, (y) => ({ transform: `translate3d(0, ${y}px, 0)` }));
    const animations = [panel.animate(move.keyframes, { duration: move.duration, fill: "forwards" })];
    const backdrop = backdropRef.current;
    if (backdrop) {
      const fade = springKeyframes(frames, (y) => ({ opacity: String(dim(y)) }));
      animations.push(backdrop.animate(fade.keyframes, { duration: fade.duration, fill: "forwards" }));
    }
    settleAnimationsRef.current = animations;
    settleTimerRef.current = window.setTimeout(resetDrag, move.duration);
  }, [panelHeight, resetDrag, stopSettle]);

  // Android predictive back: the sheet lowers with the system swipe exactly as
  // it does under a finger drag, springs back if the swipe is abandoned, and
  // on commit leaves from where the swipe put it (see `closeFrom`).
  const backOffsetRef = React.useRef(0);
  const back = React.useMemo(
    () => ({
      onProgress: (progress: number) => {
        backOffsetRef.current = progress * BACK_PREVIEW_MAX;
        cancelAnimationFrame(rafRef.current);
        window.clearTimeout(settleTimerRef.current);
        finishEnterAnimations();
        dragYRef.current = backOffsetRef.current;
        paint();
      },
      onCancel: () => {
        backOffsetRef.current = 0;
        snapBack();
      },
      onCommit: () => {
        panelRef.current?.style.setProperty("--sheet-from", `${backOffsetRef.current}px`);
        setCloseFrom(backOffsetRef.current);
        backOffsetRef.current = 0;
        resetDrag();
      },
    }),
    [finishEnterAnimations, paint, resetDrag, snapBack],
  );

  const computeVelocity = React.useCallback((): number => {
    const h = historyRef.current;
    if (h.length < 2) return 0;
    const last = h[h.length - 1];
    // window of ~80 ms
    const windowStart = last.t - 80;
    let first = h[0];
    for (let i = h.length - 1; i >= 0; i--) {
      if (h[i].t <= windowStart) {
        first = h[i];
        break;
      }
      if (i === 0) first = h[i];
    }
    const dt = last.t - first.t;
    if (dt <= 0) return 0;
    const dy = last.y - first.y;
    return dy / dt; // px/ms, positive = downward
  }, []);

  const claimDrag = React.useCallback((originY: number) => {
    draggingRef.current = true;
    dragOriginYRef.current = originY;
    setDraggingAttr(true);
    window.clearTimeout(settleTimerRef.current);
    stopSettle();
    finishEnterAnimations();
  }, [finishEnterAnimations, setDraggingAttr, stopSettle]);

  const updateDragPosition = React.useCallback((clientY: number, now: number) => {
    const origin = dragOriginYRef.current ?? startYRef.current;
    if (origin == null) return;
    const delta = clientY - origin;
    if (delta <= 0) {
      dragYRef.current = 0;
      dismissArmedRef.current = false;
      queuePaint();
      return;
    }
    // 1:1 finger tracking all the way down so the sheet glides smoothly under the thumb.
    const effective = Math.min(delta, panelHeight());
    dragYRef.current = effective;
    const threshold = Math.min(DISTANCE_THRESHOLD, panelHeight() * 0.28);
    const crossed = effective > threshold;
    if (crossed !== dismissArmedRef.current) {
      dismissArmedRef.current = crossed;
      if (crossed) haptic("selection");
    }
    queuePaint();
    historyRef.current.push({ y: clientY, t: now });
    if (historyRef.current.length > 12) historyRef.current.shift();
    const cutoff = now - 120;
    while (historyRef.current.length > 2 && historyRef.current[0].t < cutoff) {
      historyRef.current.shift();
    }
  }, [panelHeight, queuePaint]);

  const finishDrag = React.useCallback(() => {
    if (!draggingRef.current) {
      armedModeRef.current = "none";
      startXRef.current = null;
      startYRef.current = null;
      dragOriginYRef.current = null;
      historyRef.current = [];
      return;
    }
    const dragY = dragYRef.current;
    const velocity = computeVelocity();
    if (dragY > 4) {
      // Suppress any synthetic click fired right after releasing a downward drag
      // so swiping down over a list item never accidentally activates it.
      suppressClickUntilRef.current = performance.now() + 350;
    }
    const threshold = Math.min(DISTANCE_THRESHOLD, panelHeight() * 0.28);
    const shouldClose = dragY > threshold || (velocity > VELOCITY_THRESHOLD && dragY > 24);
    if (shouldClose) {
      // Write `--sheet-from` synchronously before React flips `data-closed` so
      // `sheet-out` starts from the exact pixel under the finger without jumping.
      // Leave inline transform in place until `open` becomes false so there is
      // never a 1-frame flash back to 0px before `sheet-out` engages.
      panelRef.current?.style.setProperty("--sheet-from", `${dragY}px`);
      draggingRef.current = false;
      armedModeRef.current = "none";
      startXRef.current = null;
      startYRef.current = null;
      dragOriginYRef.current = null;
      historyRef.current = [];
      dismissArmedRef.current = false;
      setDraggingAttr(false);
      setCloseFrom(dragY);
      onOpenChange(false);
    } else {
      snapBack(velocity);
    }
  }, [computeVelocity, onOpenChange, panelHeight, resetDrag, snapBack]);

  // Native non-passive touch listeners on the sheet panel so `preventDefault()`
  // actually cancels scrolling and suppresses row tap highlights while dragging.
  React.useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const target = e.target instanceof Element ? e.target : null;
      if (
        target?.closest(
          '[data-testid="sheet-close"], [data-sheet-header-action], [data-sheet-footer], [role="slider"], [data-swipe-ignore], input[type="range"]',
        )
      ) {
        return;
      }
      const touch = e.touches[0];
      const inScroll = Boolean(scrollRef.current && target && scrollRef.current.contains(target));
      if (inScroll) {
        if ((scrollRef.current?.scrollTop ?? 0) > 0) return;
        armedModeRef.current = "scroll";
      } else {
        armedModeRef.current = "header";
      }
      startXRef.current = touch.clientX;
      startYRef.current = touch.clientY;
      dragOriginYRef.current = null;
      historyRef.current = [{ y: touch.clientY, t: performance.now() }];
    };

    const onTouchMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!touch) return;
      if (!draggingRef.current) {
        if (armedModeRef.current === "none" || startXRef.current == null || startYRef.current == null) return;
        const dx = touch.clientX - startXRef.current;
        const dy = touch.clientY - startYRef.current;
        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 6) {
          armedModeRef.current = "none";
          return;
        }
        if (armedModeRef.current === "scroll") {
          const scrollTop = scrollRef.current?.scrollTop ?? 0;
          if (dy < -4 || scrollTop > 0) {
            armedModeRef.current = "none";
            return;
          }
          if (dy > DRAG_CLAIM_PX && dy > Math.abs(dx) * 1.15 && scrollTop <= 0) {
            // Claim from current touchY so the sheet begins smoothly at 0px with no jump.
            claimDrag(touch.clientY);
          } else {
            historyRef.current.push({ y: touch.clientY, t: performance.now() });
            if (historyRef.current.length > 12) historyRef.current.shift();
            return;
          }
        } else {
          if (dy < -4) {
            armedModeRef.current = "none";
            return;
          }
          if (dy > 4 && dy > Math.abs(dx)) {
            claimDrag(startYRef.current);
          } else {
            return;
          }
        }
      }
      if (draggingRef.current) {
        if (e.cancelable) e.preventDefault();
        updateDragPosition(touch.clientY, performance.now());
      }
    };

    const onTouchEnd = () => finishDrag();

    panel.addEventListener("touchstart", onTouchStart, { passive: true });
    panel.addEventListener("touchmove", onTouchMove, { passive: false });
    panel.addEventListener("touchend", onTouchEnd, { passive: true });
    panel.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      panel.removeEventListener("touchstart", onTouchStart);
      panel.removeEventListener("touchmove", onTouchMove);
      panel.removeEventListener("touchend", onTouchEnd);
      panel.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [claimDrag, finishDrag, open, updateDragPosition]);

  const handleHeaderMouseDown = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-testid="sheet-close"]') || target.closest("[data-sheet-header-action]")) return;
    if (e.button !== 0) return;
    startXRef.current = e.clientX;
    startYRef.current = e.clientY;
    historyRef.current = [{ y: e.clientY, t: performance.now() }];
    claimDrag(e.clientY);
    const onMove = (ev: MouseEvent) => updateDragPosition(ev.clientY, performance.now());
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      finishDrag();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const panelStyle = { "--sheet-from": `${closeFrom}px` } as React.CSSProperties;

  return (
    <Dialog open={open} modal={active} onOpenChange={onOpenChange} back={back}>
      {/* Keep this visit's DOM through suspension and reactivation. Let normal
          closes unmount after their exit animation, as before. */}
      <DialogPortal keepMounted={requestedOpen} hidden={!active} inert={!active} aria-hidden={!active || undefined}>
        <DialogPrimitive.Backdrop
          data-sheet-backdrop
          // forceRender: Base UI skips the backdrop of a dialog nested in
          // another, so a sheet (or ConfirmSheet) opened over a sheet left the
          // first sheet's rows undimmed and tappable-looking behind it.
          forceRender
          className="fixed inset-0 z-overlay sheet-scrim will-change-[opacity] data-open:animate-[scrim-in_320ms_var(--ease-sheet)_backwards] data-closed:animate-[scrim-out_240ms_var(--ease-sheet)_both]"
          ref={backdropRef}
        />
        <SheetPanel
          phase={closing ? "closing" : keepRowsOnExit ? "keep" : "live"}
          inert={closing}
          data-testid={testId}
          data-sheet-panel
          onClickCapture={(event) => {
            if (closing || performance.now() < suppressClickUntilRef.current) blockAction(event);
          }}
          onSubmitCapture={closing ? blockAction : undefined}
          onChangeCapture={closing ? blockAction : undefined}
          // Escape belongs to the open dialog's document listener. The key can still be addressed to the
          // previous panel when the timeline swaps its actions for a summary choice in a single commit.
          onKeyDownCapture={(event) => {
            if (closing && event.key !== "Escape") blockAction(event);
          }}
          // The panel itself takes initial focus on a tap: screen readers enter
          // the dialog at its top, and no control wears a focus ring nobody
          // asked for. A keyboard open lands on the close button (when the
          // sheet has one). Base UI still returns focus to the trigger on
          // close (A11Y-09).
          onFocusCapture={(event) => { lastFocusRef.current = event.target as HTMLElement; }}
          initialFocus={(openType) => {
            if (!active) return false;
            const target = resumeFocusRef.current;
            resumeFocusRef.current = null;
            if (target?.isConnected && panelRef.current?.contains(target)) {
              const scrollTop = scrollRef.current?.scrollTop ?? 0;
              target.focus({ preventScroll: true });
              if (scrollRef.current) scrollRef.current.scrollTop = scrollTop;
              return false;
            }
            return openType === "keyboard" && closeBtnRef.current ? closeBtnRef.current : panelRef.current;
          }}
          finalFocus={!active ? false : returnFocus ? () => {
            const target = returnFocus();
            const active = document.activeElement;
            // Explicit finalFocus bypasses Base UI's moved-focus guard. Keep
            // a successor dialog/control in charge during an animated exit.
            if (active && active !== document.body && active !== target
              && !panelRef.current?.contains(active)) return false;
            return target;
          } : undefined}
          ref={panelRef}
          tabIndex={-1}
          className="group/sheet z-sheet fixed !left-0 !right-0 !top-auto !bottom-0 !translate-x-0 !translate-y-0 !max-w-none flex h-auto has-[[data-sheet-fill]]:h-dvh max-h-[min(88dvh,calc(100dvh-var(--notice-bottom,0px)))] w-full flex-col gap-0 overflow-hidden rounded-t-[28px] rounded-b-none border-t border-border-subtle bg-surface-1 p-0 [--card:var(--surface-2)] shadow-[var(--shadow-sheet)] data-open:animate-[sheet-in_var(--dur-panel)_var(--ease-sheet)_backwards] data-closed:animate-[sheet-out_240ms_var(--ease-smooth)_both] outline-none"
          style={panelStyle}
        >
          {/* Drag zone — header + handle share one 48 px+ hit area (MOTION-06, TOUCH-10).
              The visual handle pill is centred in a 32 px tall transparent strip so
              the thumb never has to hit a 22 px target. 12 px separation from the
              close button is enforced by the header's gap. */}
          <div
            className="flex shrink-0 flex-col touch-none select-none"
            onMouseDown={handleHeaderMouseDown}
            role="presentation"
          >
            {/* Grab handle — 20 px strip, refined pill 36×4 that brightens while dragging */}
            <div className="flex h-5 shrink-0 items-end justify-center" aria-hidden="true">
              <div
                className="h-1 w-9 rounded-full bg-foreground/20 transition-[width,background-color] duration-[var(--dur-fast)] group-data-[dragging=true]/sheet:w-10 group-data-[dragging=true]/sheet:bg-foreground/45 motion-reduce:transition-none"
              />
            </div>

            {/* Header — part of the same drag zone so the whole top edge drags.
                Edge padding and the 44px icon controls stay fixed px so chrome
                matches SessionHeader/ScreenHeader without inflating at 150% text. */}
            {/* The title stands in the middle between two round buttons, as ChatGPT's
                does; a sheet with actions of its own needs that room, and starts at the left. */}
            <div
              className={cn(
                "shrink-0 items-center gap-2 px-[16px] pb-2 pt-1.5",
                headerActions ? "flex justify-between" : "grid grid-cols-[minmax(40px,1fr)_minmax(0,auto)_minmax(40px,1fr)]",
              )}
            >
              {leading || !headerActions ? (
                <span className="flex min-h-[40px] shrink-0 items-center " data-sheet-header-action>
                  {leading}
                </span>
              ) : null}
              <DialogHeader className={cn("min-w-0 flex-1 gap-0 p-0 py-1", headerActions ? "text-left" : "text-center")}>
                <DialogTitle className="text-title font-semibold leading-snug">
                  <span data-testid="sheet-title-text" title={title} className="line-clamp-2 break-words [overflow-wrap:anywhere]">{title}</span>
                </DialogTitle>
                {description ? (
                  <DialogDescription data-testid="sheet-description" title={description} className="mt-0.5 line-clamp-2 break-words text-note font-normal text-tertiary [overflow-wrap:anywhere]">{description}</DialogDescription>
                ) : null}
              </DialogHeader>
              <div className="flex shrink-0 items-center justify-end gap-2" data-sheet-header-action>
                {headerActions ? <span data-sheet-header-action>{headerActions}</span> : null}
                {hideClose ? null : (
                  <Button
                    ref={closeBtnRef}
                    variant="ghost"
                    size="icon"
                    className="size-[40px] bg-card transition-transform duration-[var(--dur-fast)] active:scale-[0.92] motion-reduce:transition-none"
                    onClick={() => {
                      haptic("selection");
                      onOpenChange(false);
                    }}
                    aria-label="Close"
                    data-testid="sheet-close"
                  >
                    <XIcon aria-hidden className="size-5" strokeWidth={1.75} />
                  </Button>
                )}
              </div>
            </div>
          </div>

          {subHeader ? <div className="shrink-0">{subHeader}</div> : null}

          {/*
            A plain overflow container, NOT Base UI's ScrollArea.

            ScrollArea's viewport is `size-full`, i.e. `height: 100%`. A
            percentage height resolves against the parent's height, and this
            popup's height is INDEFINITE — `h-auto` bounded only by
            `max-h-[85dvh]`. So the percentage fell back to auto, the viewport
            grew to its own content, and nothing ever overflowed: measured on
            the emulator, the timeline scroller reported scrollHeight 2076 and
            clientHeight 2076. With no overflow there is nothing to scroll, and
            the popup's `overflow-hidden` silently clipped everything past
            85dvh — so the sheet looked scrollable and simply was not, which is
            exactly the "can't scroll in Timeline and Agents" report.

            `min-h-0 flex-1 overflow-y-auto` on an in-flow div is the shape
            RecentDrawer already uses, and both scroll
            reliably. It keeps hug-content for short sheets, because the div
            still contributes its content height until flex clamps it.

            The data-slot is retained: TimelineSheet:227 finds this element to
            attach its load-earlier paging listener.

            Touch handling: when scrollTop === 0 a downward swipe initiates a
            sheet drag instead of scrolling (MOTION-06).
          */}
          <div
            ref={scrollRef}
            data-slot="scroll-area-viewport"
            className={cn(
              "min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain touch-pan-y border-t transition-colors duration-150 [-webkit-overflow-scrolling:touch]",
              scrolled ? "border-hairline" : "border-transparent",
            )}
            onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
          >
            {/* `clip`, not `hidden`: overflow-x:hidden makes this div a scroll
                container (overflow-y computes to auto), which breaks
                `position: sticky` headers inside sheets (ModelPicker groups). */}
            <div className="min-w-0 overflow-x-clip px-4 pb-4 pt-2">{children}</div>
          </div>

          {footer ? (
            // The buttons at the foot of a sheet are the big ones.
            <div data-sheet-footer className="relative shrink-0 bg-surface-1 p-4 pt-2 pb-[calc(env(safe-area-inset-bottom)+1rem)] [&_[data-slot=button][data-size=md]]:h-12 [&_[data-slot=button][data-size=md]]:text-row">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-full h-5 bg-gradient-to-t from-surface-1 to-transparent"
              />
              {footer}
            </div>
          ) : (
            // safe-area for sheets without a footer — pad the scroll viewport bottom via spacer
            <div className="shrink-0 pb-[env(safe-area-inset-bottom)]" aria-hidden="true" />
          )}
        </SheetPanel>
      </DialogPortal>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Shared state treatments — identical loading / empty / error in all sheets
// ---------------------------------------------------------------------------

/** `leading` of a sheet that is one step into another: the round way back. */
export function SheetBack({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" variant="ghost" size="icon" className="bg-card" aria-label={label} onClick={onClick}>
      <ArrowLeftIcon aria-hidden className="size-5" strokeWidth={1.75} />
    </Button>
  );
}

export function SheetLoading({ label = "Loading…" }: { label?: string }) {
  // Nothing for the first 180 ms so a fast fetch never flashes (MOTION-09),
  // then a small spinner. No pulsing skeleton: one busy indicator at a time.
  const [visible, setVisible] = React.useState(false);

  React.useEffect(() => {
    const t = window.setTimeout(() => setVisible(true), 180);
    return () => window.clearTimeout(t);
  }, []);

  return (
    <div className="flex flex-col items-center justify-center gap-2 py-12 text-meta text-muted-foreground" aria-label={label} aria-busy="true">
      {visible ? <Spinner /> : null}
      <span className={visible ? undefined : "sr-only"}>{label}</span>
    </div>
  );
}

/**
 * A sheet's empty body, drawn by the one EmptyState so every sheet's first
 * run looks the same. `action` is a ready control (a button, a link row).
 */
export function SheetEmpty({
  title,
  description,
  action,
  icon,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
  icon?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center">
      <EmptyState icon={icon ?? <InboxIcon />} title={title} description={description} className="py-8" />
      {action ? <div className="-mt-4 pb-6">{action}</div> : null}
    </div>
  );
}

/** A sheet's load failure: the one in-context notice, with Retry when it can. */
export function SheetError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Notice tone="danger" className="my-2" action={onRetry ? { label: "Retry", onClick: onRetry } : undefined}>
      {message}
    </Notice>
  );
}

/** A section label inside sheets for content that is not a RowGroup (whose `title` is its label). */
export function SectionLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn("px-4 pb-2 pt-4 text-ui font-medium text-muted-foreground first:pt-0", className)}>{children}</p>;
}

/** The one search field in sheets, backed by the shared SearchField primitive. */
export function SheetSearch({
  value,
  onChange,
  placeholder,
  testId,
  className,
  onKeyDown,
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  testId?: string;
  className?: string;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  autoFocus?: boolean;
}) {
  return (
    <SearchField
      value={value}
      onChange={onChange}
      placeholder={placeholder}
      testId={testId}
      className={className}
      onKeyDown={onKeyDown}
      autoFocus={autoFocus}
    />
  );
}

/**
 * Action layout for a sheet's `footer`: full-width buttons stacked in the
 * order given (primary first), 8px apart.
 */
export function SheetFooter({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div data-slot="sheet-footer" className={cn("flex flex-col gap-2 [&>*]:w-full", className)}>{children}</div>;
}

export type ConfirmSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "<Verb> <object>?" */
  title: string;
  /** One consequence sentence. */
  description: React.ReactNode;
  confirmLabel: string;
  /** danger for anything that destroys or revokes; primary otherwise. */
  tone?: "danger" | "primary";
  onConfirm: () => void;
  /** While the confirmed action runs: both buttons disable and the confirm shows `busyLabel`. */
  busy?: boolean;
  busyLabel?: string;
  cancelLabel?: string;
  /** Override the confirm button's data-testid when callers or tests target it specifically. */
  confirmTestId?: string;
  /** Extra content under the description (an inline Notice after a failure). */
  children?: React.ReactNode;
  testId?: string;
};

/**
 * The one confirmation. A sheet from the bottom, like every other choice in
 * the app, replacing the centred alert and the inline "tap again to confirm"
 * boxes, which each confirmed differently. The caller stays in charge of
 * `open`: confirm does not close it, so an async action can show `busy` and
 * then close (or keep it open with an error in `children`).
 */
export function ConfirmSheet({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  tone = "danger",
  onConfirm,
  busy = false,
  busyLabel,
  cancelLabel = "Cancel",
  confirmTestId = "confirm-sheet-confirm",
  children,
  testId,
}: ConfirmSheetProps) {
  return (
    <BottomSheet
      open={open}
      onOpenChange={(next) => { if (!busy || next) onOpenChange(next); }}
      title={title}
      testId={testId}
      hideClose
      footer={
        <SheetFooter>
          <Button
            variant={tone === "danger" ? "danger" : "primary"}
            disabled={busy}
            data-testid={confirmTestId}
            onClick={() => {
              haptic(tone === "danger" ? "warning" : "light");
              onConfirm();
            }}
          >
            {busy && busyLabel ? busyLabel : confirmLabel}
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              haptic("selection");
              onOpenChange(false);
            }}
          >
            {cancelLabel}
          </Button>
        </SheetFooter>
      }
    >
      <div className="flex flex-col gap-3 pb-2 text-center">
        <p className="text-row text-muted-foreground">{description}</p>
        {children}
      </div>
    </BottomSheet>
  );
}
