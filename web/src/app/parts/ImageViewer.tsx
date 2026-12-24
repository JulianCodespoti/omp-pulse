"use client";

import { CheckIcon, DownloadIcon, MessageSquarePlusIcon, MicIcon, Share2Icon, XIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

import { usePictureComments } from "../comments/PictureComments";
import { Microphone } from "../composer/DictationScope";
import type { DictationCapture } from "../../runtime/dictation-capture";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { showToast } from "@/app/Notices";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { CommentSubject } from "@/domain/result-comment";
import { prefersReducedMotion } from "@/platform/appearance";
import { isNativeShell } from "@/platform/native-shell";
import type { Picture } from "./PictureSet";

// Full-screen image viewer with pinch, pan, double-tap and wheel zoom.
//
// The previous viewer was a static `object-contain` <img> that closed on tap,
// so a screenshot in the chat could never be read at more than screen width.
// Page-level pinch zoom is no help: it scales the whole app shell, and inside
// the Android WebView it is off entirely. Gestures are handled here with
// pointer events rather than a gesture library, because this ships in the
// eager chat chunk (see the bundle guard in components/markdown.tsx).
//
// Transform model: the image is laid out centred at scale 1, then
// `translate(tx, ty) scale(s)` with origin at its centre. A screen point f
// (relative to the container centre) maps to image-local q = (f - t) / s, so
// zooming about f to s' keeps q fixed with t' = f - (f - t) * s' / s.
//
// At scale 1 a sideways drag goes to the picture beside this one (`turn`). The
// three stand side by side on one strip, each under its own key, so the one that
// slid in stays the element that was decoded and nothing blinks.
//
// While the person is commenting (`usePictureComments`), one finger means a
// place: a tap points at a spot, a drag draws a box, and neither zooms, closes
// nor moves the picture. Two fingers still zoom and move it.

const MIN_SCALE = 1;
const MAX_SCALE = 8;
const DOUBLE_TAP_SCALE = 3;
const DOUBLE_TAP_MS = 300;
const TAP_SLOP_PX = 8;
// Swipe-down dismiss at scale 1: release past this distance, or flick faster
// than the speed, to close; the backdrop is fully faded by DISMISS_FADE_PX.
const DISMISS_DISTANCE_PX = 96;
const DISMISS_FLICK_PX_PER_MS = 0.5;
const DISMISS_FADE_PX = 400;
// Going to the next picture: past this part of the screen, or a flick that way.
const TURN_PART = 0.25;
const TURN_FLICK_PX_PER_MS = 0.4;
const TURN_MS = 200;
const TURN_GAP_PX = 24;

type Point = { x: number; y: number };

// Subscribe only while the viewer is open. A meter tick must not re-render
// every thumbnail in a long conversation or disturb the zoom gesture.
function ImageRecording({ capture }: { capture: DictationCapture }) {
  const { status } = useSyncExternalStore(capture.subscribe, capture.getSnapshot);
  if (status === "idle") return null;
  return (
    <button type="button" data-testid="image-dictation" aria-label="Finish dictation and insert into original draft"
      className="pressable pointer-events-auto flex min-h-11 items-center gap-1.5 px-2 text-ui text-white"
      disabled={status !== "recording"} onClick={capture.stop}>
      <MicIcon aria-hidden className="size-4 text-red-400" />
      {status === "recording" ? <>Done<CheckIcon aria-hidden className="size-4" /></> : status === "requesting" ? "Starting…" : "Finishing…"}
    </button>
  );
}

export function ImageViewer({
  src,
  alt,
  mimeType = "image/png",
  open,
  onOpenChange,
  subject,
  startCommenting = false,
  turn = null,
}: {
  /** Null while it is on its way. */
  src: string | null;
  alt?: string;
  mimeType?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What a comment on this picture is about; without it, none can be made. */
  subject?: CommentSubject | null;
  /** Opened to comment, not to look: the first tap points at a spot, and Done closes the viewer. */
  startCommenting?: boolean;
  /** The pictures it stands among. */
  turn?: {
    id: string;
    failed?: boolean;
    previous: (Picture & { id: string }) | null;
    next: (Picture & { id: string }) | null;
    /** The `at`th `of` them. */
    at: number;
    of: number;
    go: (by: -1 | 1) => void;
  } | null;
}) {
  const capture = useContext(Microphone);
  const fileName = `image.${mimeType.split("/")[1]?.split("+")[0] || "png"}`;
  // Web Share with files exists on Android Chrome/WebView but not desktop
  // Firefox; offer Share only where the browser can actually do it.
  const canShareFiles =
    open &&
    src !== null &&
    typeof navigator.canShare === "function" &&
    navigator.canShare({ files: [new File([], fileName, { type: mimeType })] });
  const [sharing, setSharing] = useState(false);
  const shareGeneration = useRef(0);
  const shareMounted = useRef(false);
  const shareOpen = useRef(false);
  const shareAttempt = useRef<{ controller: AbortController; issued: boolean } | null>(null);
  const invalidateShare = useCallback(() => {
    shareGeneration.current++;
    const attempt = shareAttempt.current;
    // Preparation belongs to this visit. An already-issued native share cannot
    // be canceled: keep its lease until the browser settles it.
    if (attempt && !attempt.issued) {
      shareAttempt.current = null;
      attempt.controller.abort();
    }
  }, []);
  useLayoutEffect(() => {
    shareMounted.current = true;
    shareOpen.current = open;
    setSharing(shareAttempt.current !== null);
    return () => {
      shareMounted.current = false;
      invalidateShare();
    };
  }, [open, src, mimeType, invalidateShare]);
  const changeOpen = (nextOpen: boolean) => {
    if (!nextOpen) {
      shareOpen.current = false;
      invalidateShare();
      setSharing(shareAttempt.current !== null);
    }
    onOpenChange(nextOpen);
  };
  const share = async () => {
    if (src === null || !shareOpen.current || !shareMounted.current || shareAttempt.current) return;
    const generation = shareGeneration.current;
    const current = () => generation === shareGeneration.current;
    const attempt = { controller: new AbortController(), issued: false };
    shareAttempt.current = attempt;
    setSharing(true);
    try {
      const response = await fetch(src, { signal: attempt.controller.signal });
      if (!current()) return;
      const blob = await response.blob();
      if (!current()) return;
      attempt.issued = true;
      await navigator.share({ files: [new File([blob], fileName, { type: blob.type || mimeType })] });
    } catch (error) {
      if (current() && !(error instanceof DOMException && error.name === "AbortError")) showToast("Could not share the image", "error");
    } finally {
      if (shareAttempt.current === attempt) {
        shareAttempt.current = null;
        if (shareMounted.current) setSharing(false);
      }
    }
  };
  const stageRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const marksRef = useRef<HTMLDivElement | null>(null);
  const comments = usePictureComments({ subject, open, startCommenting, image: imgRef, onDone: () => changeOpen(false) });
  const commenting = comments.active;
  const focusRef = useRef(comments.focus);
  // Mutable view state: gestures write the transform straight to the DOM
  // instead of re-rendering React on every pointermove.
  const view = useRef({ s: 1, tx: 0, ty: 0 });
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<{
    start: Point;
    moved: boolean;
    /** Two fingers were down since the last tap or drag began: the one left over goes on moving the picture. */
    pinched: boolean;
    pinchDist: number;
    pinchMid: Point;
    lastTap: number;
    lastTapAt: Point;
    dismissing: boolean;
    /** The strip follows the finger to the picture beside this one. */
    turning: boolean;
    /** Smoothed speed of the single finger, px per ms. */
    vx: number;
    vy: number;
    lastMoveAt: number;
  }>({
    start: { x: 0, y: 0 },
    moved: false,
    pinched: false,
    pinchDist: 0,
    pinchMid: { x: 0, y: 0 },
    lastTap: 0,
    lastTapAt: { x: 0, y: 0 },
    dismissing: false,
    turning: false,
    vx: 0,
    vy: 0,
    lastMoveAt: 0,
  });

  const apply = useCallback((animate: boolean) => {
    const img = imgRef.current;
    if (!img) return;
    const { s, tx, ty } = view.current;
    img.style.transition = animate ? "transform 180ms ease-out" : "none";
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`;
    const marks = marksRef.current;
    if (marks) {
      marks.style.width = `${img.offsetWidth}px`;
      marks.style.height = `${img.offsetHeight}px`;
      marks.style.transition = img.style.transition;
      marks.style.transform = `translate(-50%, -50%) ${img.style.transform}`;
      marks.style.setProperty("--zoom", String(s));
    }
    if (stageRef.current) {
      stageRef.current.style.cursor = s > 1 ? "grab" : "zoom-in";
    }
  }, []);

  // Keep the image covering the viewport where it can: no panning past an
  // edge, and centred on any axis where it is smaller than the screen.
  const clamp = useCallback(() => {
    const img = imgRef.current;
    const stage = stageRef.current;
    if (!img || !stage) return;
    const v = view.current;
    v.s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.s));
    const maxX = Math.max(0, (img.offsetWidth * v.s - stage.clientWidth) / 2);
    const maxY = Math.max(0, (img.offsetHeight * v.s - stage.clientHeight) / 2);
    v.tx = Math.min(maxX, Math.max(-maxX, v.tx));
    v.ty = Math.min(maxY, Math.max(-maxY, v.ty));
  }, []);

  // Screen point relative to the stage centre.
  const local = useCallback((clientX: number, clientY: number): Point => {
    const r = stageRef.current!.getBoundingClientRect();
    return { x: clientX - r.left - r.width / 2, y: clientY - r.top - r.height / 2 };
  }, []);

  const zoomAbout = useCallback((f: Point, next: number) => {
    const v = view.current;
    const s2 = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
    v.tx = f.x - ((f.x - v.tx) * s2) / v.s;
    v.ty = f.y - ((f.y - v.ty) * s2) / v.s;
    v.s = s2;
  }, []);

  const reset = useCallback(() => {
    view.current = { s: 1, tx: 0, ty: 0 };
    pointers.current.clear();
  }, []);

  useEffect(() => {
    if (open) reset();
  }, [open, reset]);

  const slide = useCallback((x: number, animate = false) => {
    const strip = stripRef.current;
    if (!strip) return;
    strip.style.transition = animate ? `transform ${TURN_MS}ms ease-out` : "none";
    strip.style.transform = x ? `translateX(${x}px)` : "";
  }, []);
  // The picture beside is now the one shown: its place on the strip is the middle.
  const shownId = turn?.id;
  useLayoutEffect(() => {
    slide(0);
    reset();
    apply(false);
  }, [shownId, slide, reset, apply]);
  /** Set while the strip slides to its end. Called early by a finger that does not wait for it. */
  const arrive = useRef<(() => void) | null>(null);
  useEffect(() => () => { arrive.current = null; }, []);
  const turnTo = (by: -1 | 1) => {
    if (!turn || commenting || view.current.s > 1 || !(by < 0 ? turn.previous : turn.next)) return slide(0, !prefersReducedMotion());
    arrive.current?.();
    const land = () => {
      if (arrive.current !== land) return;
      arrive.current = null;
      flushSync(() => turn.go(by));
    };
    arrive.current = land;
    if (prefersReducedMotion()) return land();
    slide(-by * ((stageRef.current?.clientWidth ?? 0) + TURN_GAP_PX), true);
    window.setTimeout(land, TURN_MS);
  };

  // The stage changed size: the words about a spot opened, the keyboard came
  // up, the phone was turned. What is being written about stays in sight.
  const settle = useCallback(() => {
    const img = imgRef.current;
    const focus = focusRef.current;
    if (img && focus) {
      const v = view.current;
      v.tx = -(focus.x + focus.width / 2 - 0.5) * img.offsetWidth * v.s;
      v.ty = -(focus.y + focus.height / 2 - 0.5) * img.offsetHeight * v.s;
    }
    clamp();
    apply(false);
  }, [clamp, apply]);
  useLayoutEffect(() => {
    focusRef.current = comments.focus;
  }, [comments.focus]);
  const bindMarks = useCallback((marks: HTMLDivElement | null) => {
    marksRef.current = marks;
    apply(false);
  }, [apply]);

  // The dismiss drag fades the dialog's own black; null once the popup unmounts.
  const setBackdrop = useCallback((alpha: number, animate: boolean) => {
    const popup = popupRef.current;
    if (!popup) return;
    popup.style.transition = animate ? "background-color 180ms ease-out" : "none";
    popup.style.backgroundColor = alpha >= 1 ? "" : `rgba(0, 0, 0, ${alpha})`;
  }, []);

  // Wheel must be a non-passive native listener to preventDefault; React's
  // onWheel is passive. Ctrl+wheel is how trackpad pinch arrives on desktop.
  // Attached from a callback ref, not an effect keyed on `open`: the dialog
  // mounts its popup a frame after `open` flips, so an effect sees a null
  // stage and never binds (wheel zoom was dead in the first cut).
  const bindStage = useCallback(
    (stage: HTMLDivElement | null) => {
      stageRef.current = stage;
      if (!stage) return;
      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
        zoomAbout(local(e.clientX, e.clientY), view.current.s * factor);
        clamp();
        apply(false);
      };
      stage.addEventListener("wheel", onWheel, { passive: false });
      // `touch-action: none` stops the scroll but not what follows it: Chromium takes a flick that
      // closed the viewer for a scroll still running, and spends the next tap on stopping it.
      const claim = (e: TouchEvent) => e.preventDefault();
      stage.addEventListener("touchmove", claim, { passive: false });
      const resized = new ResizeObserver(settle);
      resized.observe(stage);
      return () => {
        stage.removeEventListener("wheel", onWheel);
        stage.removeEventListener("touchmove", claim);
        resized.disconnect();
      };
    },
    [zoomAbout, local, clamp, apply, settle],
  );

  const pinchState = () => {
    const [a, b] = [...pointers.current.values()];
    return {
      dist: Math.hypot(a.x - b.x, a.y - b.y),
      mid: local((a.x + b.x) / 2, (a.y + b.y) / 2),
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    arrive.current?.();
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (pointers.current.size === 1) {
      g.start = { x: e.clientX, y: e.clientY };
      g.moved = false;
      g.pinched = false;
      g.dismissing = false;
      g.turning = false;
      g.vx = 0;
      g.vy = 0;
      g.lastMoveAt = e.timeStamp;
    } else if (pointers.current.size === 2) {
      if (g.dismissing) {
        // A second finger turns the drag into a pinch: put the picture back.
        g.dismissing = false;
        view.current.tx = 0;
        view.current.ty = 0;
        setBackdrop(1, false);
      }
      if (g.turning) {
        g.turning = false;
        slide(0);
      }
      const p = pinchState();
      g.pinchDist = p.dist;
      g.pinchMid = p.mid;
      g.moved = true;
      g.pinched = true;
      if (commenting) comments.draw(g.start);
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, cur);
    const g = gesture.current;
    const v = view.current;
    if (pointers.current.size >= 2) {
      const p = pinchState();
      if (g.pinchDist > 0) zoomAbout(p.mid, (v.s * p.dist) / g.pinchDist);
      // Two-finger drag pans while pinching.
      v.tx += p.mid.x - g.pinchMid.x;
      v.ty += p.mid.y - g.pinchMid.y;
      g.pinchDist = p.dist;
      g.pinchMid = p.mid;
    } else {
      if (Math.hypot(cur.x - g.start.x, cur.y - g.start.y) > TAP_SLOP_PX) g.moved = true;
      if (commenting && !g.pinched) {
        if (g.moved) comments.draw(g.start, cur);
        return;
      }
      const dt = e.timeStamp - g.lastMoveAt;
      // Smoothed so one jittery last sample cannot decide a flick.
      if (dt > 0) {
        g.vx = 0.5 * g.vx + 0.5 * ((cur.x - prev.x) / dt);
        g.vy = 0.5 * g.vy + 0.5 * ((cur.y - prev.y) / dt);
      }
      g.lastMoveAt = e.timeStamp;
      if (v.s > 1) {
        v.tx += cur.x - prev.x;
        v.ty += cur.y - prev.y;
      } else if (turn && turn.of > 1 && !commenting && !g.dismissing && !g.turning && g.moved && Math.abs(cur.x - g.start.x) > Math.abs(cur.y - g.start.y)) {
        g.turning = true;
      } else if (!commenting && !g.dismissing && !g.turning && g.moved && cur.y - g.start.y > 0 && cur.y - g.start.y > Math.abs(cur.x - g.start.x)) {
        // At scale 1 there is nothing to pan, so a mostly-downward drag is the dismiss gesture.
        g.dismissing = true;
      }
      if (g.turning && turn) {
        const x = cur.x - g.start.x;
        // Nothing on that side: it gives a little, and says so.
        slide((x > 0 ? turn.previous : turn.next) ? x : x * 0.25);
        return;
      }
      if (g.dismissing) {
        // Follows the finger and is deliberately not clamped (clamp pins a
        // fitted picture to the centre).
        v.tx = cur.x - g.start.x;
        v.ty = Math.max(0, cur.y - g.start.y);
        apply(false);
        setBackdrop(Math.max(0.15, 1 - v.ty / DISMISS_FADE_PX), false);
        return;
      }
    }
    clamp();
    apply(false);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!pointers.current.delete(e.pointerId)) return;
    const g = gesture.current;
    if (g.turning) {
      g.turning = false;
      const x = e.clientX - g.start.x;
      const isFar = Math.abs(x) >= (stageRef.current?.clientWidth ?? 0) * TURN_PART;
      const isFlick = Math.abs(g.vx) >= TURN_FLICK_PX_PER_MS && g.vx > 0 === x > 0;
      if (e.type !== "pointercancel" && (isFar || isFlick)) turnTo(x > 0 ? -1 : 1);
      else slide(0, !prefersReducedMotion());
      return;
    }
    if (g.dismissing) {
      // One finger dragged the picture down at scale 1: far enough, or flicked,
      // closes; anything less springs back.
      g.dismissing = false;
      const dy = view.current.ty;
      if (e.type !== "pointercancel" && (dy >= DISMISS_DISTANCE_PX || (dy > TAP_SLOP_PX && g.vy >= DISMISS_FLICK_PX_PER_MS))) {
        changeOpen(false);
        return;
      }
      view.current.tx = 0;
      view.current.ty = 0;
      apply(!prefersReducedMotion());
      setBackdrop(1, !prefersReducedMotion());
      return;
    }
    if (pointers.current.size === 1) {
      // Lifting one finger of a pinch: continue as a pan from the survivor
      // without a jump, and never treat the release as a tap.
      const [rest] = pointers.current.values();
      g.start = rest;
      return;
    }
    if (commenting) {
      // A tap is taken from the click that follows it (`onClick`).
      if (!g.moved || g.pinched) return;
      if (e.type === "pointercancel") comments.draw(g.start);
      else comments.drop(g.start, { x: e.clientX, y: e.clientY });
      return;
    }
    if (pointers.current.size > 0 || g.moved || e.type === "pointercancel") return;
    const now = e.timeStamp;
    const at = { x: e.clientX, y: e.clientY };
    // The stage owns the pointer (capture), so the event target is always the
    // stage: judge "outside the picture" from its on-screen box instead. A tap
    // on the black around it closes the viewer, as in the platform photo viewer.
    const box = imgRef.current?.getBoundingClientRect();
    if (box && (at.x < box.left || at.x > box.right || at.y < box.top || at.y > box.bottom)) {
      changeOpen(false);
      return;
    }
    const isDouble =
      now - g.lastTap < DOUBLE_TAP_MS &&
      Math.hypot(at.x - g.lastTapAt.x, at.y - g.lastTapAt.y) < TAP_SLOP_PX * 4;
    if (isDouble) {
      g.lastTap = 0;
      if (view.current.s > 1) view.current = { s: 1, tx: 0, ty: 0 };
      else zoomAbout(local(at.x, at.y), DOUBLE_TAP_SCALE);
      clamp();
      apply(true);
      return;
    }
    g.lastTap = now;
    g.lastTapAt = at;
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Back and Escape leave commenting first, and the picture after it.
        if (!next && commenting) comments.leave();
        else changeOpen(next);
      }}
    >
      <DialogContent
        ref={popupRef}
        showCloseButton={false}
        // A sideways swipe is for the next picture, and opened the chat list beneath it.
        data-swipe-ignore=""
        // Focus the stage, not the first button: auto-focusing Close drew a
        // focus ring on it every time the viewer opened from a tap.
        initialFocus={stageRef}
        // Full-bleed black, like the platform photo viewer: no translucent
        // chat showing through, no frame around the picture. The drag-down
        // dismiss fades this background inline.
        className="flex h-dvh w-screen max-w-none flex-col gap-0 rounded-none bg-black p-0 ring-0 shadow-none sm:max-w-none"
        onKeyDown={(event) => {
          if (!commenting && (event.key === "ArrowLeft" || event.key === "ArrowRight")) turnTo(event.key === "ArrowLeft" ? -1 : 1);
        }}
      >
        <DialogTitle className="sr-only">{alt || "Image"}</DialogTitle>
        <div
          ref={bindStage}
          data-testid="image-viewer-stage"
          tabIndex={-1}
          data-commenting={commenting || undefined}
          className={cn(
            "relative flex min-h-0 w-full flex-1 touch-none items-center justify-center overflow-hidden outline-none select-none",
            commenting ? "!cursor-crosshair" : "cursor-zoom-in",
          )}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          // Keeps the keyboard up when the spot is moved while its words are being written.
          onMouseDown={commenting ? (event) => event.preventDefault() : undefined}
          // Not on the release of the finger: the words open where the finger
          // was, and the click that comes after the release pressed whatever
          // of theirs was now under it.
          onClick={commenting ? (event) => {
            if (!gesture.current.moved) comments.tap({ x: event.clientX, y: event.clientY });
          } : undefined}
        >
          <div ref={stripRef} className="absolute inset-0">
            {[
              { side: 0, id: shownId ?? "only", src, alt, mimeType, failed: turn?.failed },
              ...(turn?.previous && !commenting ? [{ side: -1, ...turn.previous }] : []),
              ...(turn?.next && !commenting ? [{ side: 1, ...turn.next }] : []),
            ].map((picture) => (
              <div
                key={picture.id}
                aria-hidden={picture.side !== 0 || undefined}
                className="absolute inset-0 flex items-center justify-center"
                style={picture.side ? { transform: `translateX(calc(${picture.side * 100}% + ${picture.side * TURN_GAP_PX}px))` } : undefined}
              >
                {picture.src ? (
                  <img
                    ref={picture.side ? undefined : imgRef}
                    src={picture.src}
                    alt={picture.alt ?? ""}
                    draggable={false}
                    onLoad={picture.side ? undefined : () => apply(false)}
                    // An SVG is drawn for paper: its black lines vanish on this black.
                    className={cn("max-h-full max-w-full object-contain will-change-transform", picture.mimeType === "image/svg+xml" && "bg-white")}
                  />
                ) : picture.failed ? <p className="text-ui text-white/70">Couldn’t load image</p> : <Spinner size={24} className="text-white/70" />}
              </div>
            ))}
          </div>
          {commenting ? (
            <div ref={bindMarks} aria-hidden className="pointer-events-none absolute left-1/2 top-1/2">{comments.marks}</div>
          ) : null}
        </div>
        {commenting ? comments.panel : null}
        {/* One top bar on a soft scrim: Close leads (the Android back/close
            position), Share/Download trail. Bare white glyphs, no circle boxes;
            each keeps a 44px target. */}
        <div className={cn(
          "pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between bg-linear-to-b from-black/60 to-transparent px-1 pb-6 pt-[max(0.25rem,env(safe-area-inset-top))]",
          commenting && "hidden",
        )}>
          <button
            type="button"
            aria-label="Close image"
            onClick={() => changeOpen(false)}
            className="pressable pointer-events-auto flex size-11 items-center justify-center rounded-full text-white outline-none focus-visible:ring-2 focus-visible:ring-white/70"
          >
            <XIcon aria-hidden className="size-6" />
          </button>
          {turn && turn.of > 1 ? (
            <span data-testid="image-viewer-count" aria-live="polite" className="mr-auto text-ui text-white/80 tabular-nums">{turn.at} of {turn.of}</span>
          ) : null}
          {open && capture ? <ImageRecording capture={capture} /> : null}
          <div className="pointer-events-auto flex">
            {comments.start ? (
              <button
                type="button"
                aria-label={comments.count ? `Comment on this picture, ${comments.count} so far` : "Comment on this picture"}
                data-testid="picture-comment"
                onClick={comments.start}
                className="pressable flex h-11 min-w-11 items-center justify-center gap-1 rounded-full px-2 text-ui text-white tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-white/70"
              >
                <MessageSquarePlusIcon aria-hidden className="size-5" />
                {comments.count || null}
              </button>
            ) : null}
            {canShareFiles ? (
              <button
                type="button"
                aria-label="Share image"
                disabled={sharing}
                aria-busy={sharing}
                onClick={() => void share()}
                className="pressable flex size-11 items-center justify-center rounded-full text-white outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:opacity-50"
              >
                <Share2Icon aria-hidden className="size-5" />
              </button>
            ) : null}
            {/* The Android shell cannot save from an anchor download; Share above
                is the only save path there. */}
            {src !== null && !isNativeShell() ? (
              <a
                href={src}
                download={fileName}
                aria-label="Download image"
                className="pressable flex size-11 items-center justify-center rounded-full text-white outline-none focus-visible:ring-2 focus-visible:ring-white/70"
              >
                <DownloadIcon aria-hidden className="size-5" />
              </a>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
