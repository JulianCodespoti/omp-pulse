"use client";

import { useCallback, useRef, useState, type JSX, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";

import { thinkingButtonLabel } from "../sessions/thinking-levels";

const GAUGE_START_DEG = -120;
const GAUGE_SWEEP_DEG = 240;

/** Normalized 0..1 position of `choice` within `choices` (0 = lowest effort, 1 = highest). */
export function effortRatio(choices: readonly string[], current: string | undefined): number {
  if (choices.length <= 1) return current && current !== "off" ? 0.65 : 0;
  const idx = current ? choices.indexOf(current) : -1;
  if (idx < 0) return 0.5;
  return idx / (choices.length - 1);
}

/**
 * ChatGPT 1.2026.328's `ComposerModelGaugeView`: a compact 240° speedometer arc
 * with a rotating needle that springs smoothly to the active thinking effort.
 */
export function EffortGaugeIcon({
  ratio,
  size = 16,
  className,
}: {
  /** 0..1 effort level (0 = off/minimal, 1 = max). */
  ratio: number;
  size?: number;
  className?: string;
}): JSX.Element {
  const clamped = Math.max(0, Math.min(1, ratio));
  const angle = GAUGE_START_DEG + clamped * GAUGE_SWEEP_DEG;
  // Radius 7 around (10, 11): 240° arc length = (240/360) * 2π * 7 ≈ 29.32.
  const arcLen = 29.32;
  const dashOffset = arcLen * (1 - clamped);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
      data-testid="effort-gauge-icon"
      className={cn("shrink-0", className)}
    >
      {/* Background 240° track */}
      <path
        d="M 3.94 14.5 A 7 7 0 1 1 16.06 14.5"
        stroke="currentColor"
        strokeOpacity="0.24"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      {/* Active filled arc */}
      <path
        d="M 3.94 14.5 A 7 7 0 1 1 16.06 14.5"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeDasharray={arcLen}
        strokeDashoffset={dashOffset}
        className="transition-[stroke-dashoffset] duration-[220ms] ease-[cubic-bezier(0.22,1.08,0.36,1)] motion-reduce:transition-none"
      />
      {/* Rotating needle */}
      <g
        style={{
          transformOrigin: "10px 11px",
          transform: `rotate(${angle}deg)`,
        }}
        className="transition-transform duration-[220ms] ease-[cubic-bezier(0.22,1.08,0.36,1)] motion-reduce:transition-none"
      >
        <line
          x1="10"
          y1="11"
          x2="10"
          y2="6.2"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </g>
      <circle cx="10" cy="11" r="1.4" fill="currentColor" />
    </svg>
  );
}

/**
 * ChatGPT 1.2026.328's `ModelPickerSliderRail` (`lmn1` / `l6p0`):
 * - 40px full-capsule pill track with 4px inset padding (`l6p0`: 40dp rail, 28dp thumb, 4dp ticks)
 * - Continuous blue-to-violet luminous fill that intensifies with effort
 * - 28px gliding pill thumb carrying the live rotating speedometer needle
 * - Liquid stretch (`0.584 / 228`) + floating callout bubble (`ModelPickerSliderPopup`)
 *   above the thumb while scrubbing, snapping with `0.875 / 1500` physics on release
 */
export function EffortGaugeSlider({
  choices,
  value,
  onSelect,
  disabled = false,
  testId = "composer-thinking",
  optionTestId = "composer-thinking-option",
  headerTrailing,
  className,
}: {
  choices: readonly string[];
  value: string | undefined;
  onSelect: (choice: string) => void;
  disabled?: boolean;
  testId?: string;
  optionTestId?: string;
  compactLabels?: boolean;
  /** Optional inline control tucked on the right of the compact header (e.g. Fast mode pill). */
  headerTrailing?: ReactNode;
  className?: string;
}): JSX.Element {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [scrub, setScrub] = useState<{ index: number; ratio: number } | null>(null);
  const dragRef = useRef<{ active: boolean; moved: boolean; startX: number; index: number }>({
    active: false,
    moved: false,
    startX: 0,
    index: -1,
  });

  const committedIndex = value ? choices.indexOf(value) : -1;
  const activeIndex = scrub !== null ? scrub.index : committedIndex;
  const activeChoice = activeIndex >= 0 ? choices[activeIndex] : value;
  const maxStep = Math.max(1, choices.length - 1);
  const committedRatio = activeIndex >= 0 ? activeIndex / maxStep : 0;
  // While scrubbing, blend continuous finger position with subtle magnetic pull toward the active stop.
  const visualRatio = scrub !== null
    ? scrub.ratio * 0.72 + (scrub.index / maxStep) * 0.28
    : committedRatio;
  const gaugeRatio = scrub !== null ? scrub.ratio : effortRatio(choices, activeChoice);
  const scrubbing = scrub !== null;
  const isOff = activeChoice === "off";

  const metricsFromClientX = useCallback(
    (clientX: number): { index: number; ratio: number } => {
      const el = railRef.current;
      if (!el || choices.length === 0) return { index: 0, ratio: 0 };
      const rect = el.getBoundingClientRect();
      // Inset by 4px of track padding plus half the 36px thumb width so edges align cleanly at 0% and 100%.
      const inset = 22;
      const span = Math.max(1, rect.width - inset * 2);
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left - inset) / span));
      const index = Math.round(ratio * (choices.length - 1));
      return { index, ratio };
    },
    [choices.length],
  );

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const m = metricsFromClientX(event.clientX);
    dragRef.current = { active: true, moved: false, startX: event.clientX, index: m.index };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (disabled || !drag.active) return;
    const m = metricsFromClientX(event.clientX);
    if (!drag.moved && Math.abs(event.clientX - drag.startX) >= 6) {
      drag.moved = true;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic or detached pointers cannot be captured.
      }
    }
    if (!drag.moved) return;
    if (m.index !== drag.index) {
      drag.index = m.index;
      haptic("selection");
    }
    setScrub(m);
  };

  const finishDrag = (event: PointerEvent<HTMLDivElement>, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag.active) return;
    const wasDrag = drag.moved;
    const chosenIdx = drag.index;
    drag.active = false;
    drag.moved = false;
    setScrub(null);
    if (wasDrag) {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release errors on detached pointers.
      }
      if (!disabled && commit && chosenIdx >= 0 && chosenIdx < choices.length) {
        const next = choices[chosenIdx]!;
        if (next !== value) onSelect(next);
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || choices.length === 0) return;
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = value ? choices.indexOf(value) : 0;
    const next = choices[((at < 0 ? 0 : at) + step + choices.length) % choices.length]!;
    if (next !== value) {
      haptic("selection");
      onSelect(next);
    }
    const group = event.currentTarget;
    requestAnimationFrame(() => {
      group.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(next)}"]`)?.focus();
    });
  };

  // Thumb center moves across [18px, 100% - 18px] inside the inner 32px-tall capsule track.
  const thumbCenterExpr = `calc(18px + (100% - 36px) * ${visualRatio.toFixed(4)})`;
  const fillWidthExpr = `calc(36px + (100% - 36px) * ${visualRatio.toFixed(4)})`;

  return (
    <div
      role="radiogroup"
      aria-label="Thinking"
      data-testid={testId}
      data-level={activeChoice ?? ""}
      onKeyDown={handleKeyDown}
      className={cn("select-none", disabled && "opacity-55", className)}
    >
      <div className="flex items-center justify-between gap-2 pb-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-meta">
          <span className="font-medium text-muted-foreground">Thinking</span>
          {activeChoice ? (
            <>
              <span aria-hidden className="text-tertiary">·</span>
              <span className="font-semibold text-foreground">{thinkingButtonLabel(activeChoice)}</span>
            </>
          ) : null}
        </span>
        {headerTrailing}
      </div>

      {/* ChatGPT l6p0 40px full-capsule slider rail with 4px inset */}
      <div
        ref={railRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(event) => finishDrag(event, true)}
        onPointerCancel={(event) => finishDrag(event, false)}
        className="relative h-10 min-w-0 touch-none rounded-full bg-surface-2/90 p-1 ring-1 ring-inset ring-border-subtle shadow-[inset_0_1px_2px_oklch(0_0_0/0.28)]"
      >
        {/* Floating scrub callout popup (ModelPickerSliderPopup) */}
        {scrubbing && activeChoice ? (
          <div
            aria-hidden
            data-testid="effort-slider-popup"
            className="pointer-events-none absolute bottom-full z-raised mb-2 -translate-x-1/2 whitespace-nowrap rounded-full bg-foreground px-2.5 py-1 text-meta font-semibold text-background shadow-[var(--shadow-float)] animate-in fade-in-0 zoom-in-90 duration-150"
            style={{ left: `clamp(2rem, ${thumbCenterExpr}, 100% - 2rem)` }}
          >
            {thinkingButtonLabel(activeChoice)}
          </div>
        ) : null}

        {/* Inner track surface (clips luminous gradient fill cleanly to capsule shape) */}
        <div aria-hidden className="relative size-full overflow-hidden rounded-full">
          {/* Luminous ChatGPT gradient progress fill (bhn1 blue → violet wash) */}
          {activeIndex >= 0 ? (
            <span
              className={cn(
                "absolute inset-y-0 left-0 rounded-full",
                !scrubbing && "transition-[width,opacity] duration-[220ms] ease-[cubic-bezier(0.22,1.08,0.36,1)] motion-reduce:transition-none",
              )}
              style={{
                width: fillWidthExpr,
                opacity: isOff ? 0 : Math.max(0.45, Math.min(1, 0.38 + visualRatio * 0.62)),
                backgroundImage:
                  "linear-gradient(90deg, oklch(0.68 0.14 250 / 0.32) 0%, oklch(0.64 0.16 292 / 0.56) 100%)",
              }}
            />
          ) : null}

          {/* l6p0 4px discrete snap-stop dots */}
          {choices.map((choice, idx) => {
            const stopRatio = idx / maxStep;
            const stopCenter = `calc(18px + (100% - 36px) * ${stopRatio.toFixed(4)})`;
            const passed = activeIndex >= 0 && idx < activeIndex;
            const current = idx === activeIndex;
            return (
              <span
                key={choice}
                className={cn(
                  "pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition-opacity duration-[var(--dur-fast)]",
                  current ? "opacity-0" : passed ? "bg-foreground/55 opacity-100" : "bg-foreground/22 opacity-100",
                )}
                style={{ left: stopCenter }}
              />
            );
          })}

          {/* l6p0 32px gliding pill thumb carrying the live EffortGaugeIcon */}
          {activeIndex >= 0 ? (
            <span
              data-testid="effort-slider-indicator"
              className={cn(
                "pointer-events-none absolute top-1/2 flex h-8 w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-foreground text-background shadow-[0_2px_6px_oklch(0_0_0/0.35),inset_0_1px_0_oklch(1_0_0/0.4)]",
                scrubbing
                  ? "scale-x-[1.12] scale-y-[1.06] motion-reduce:transition-none transition-transform duration-[180ms] ease-[cubic-bezier(0.22,1.25,0.36,1)]"
                  : "scale-100 transition-[left,transform] duration-[220ms] ease-[cubic-bezier(0.22,1.08,0.36,1)] motion-reduce:transition-none",
              )}
              style={{ left: thumbCenterExpr }}
            >
              <EffortGaugeIcon ratio={gaugeRatio} size={14} />
            </span>
          ) : null}
        </div>

        {/* Accessible tap zones spanning each stop (extended hit height to 44px) */}
        <div className="absolute inset-x-0 -inset-y-0.5 flex items-stretch">
          {choices.map((choice, idx) => {
            const fullLabel = thinkingButtonLabel(choice);
            return (
              <button
                key={choice}
                type="button"
                role="radio"
                aria-checked={choice === value}
                aria-label={fullLabel}
                disabled={disabled}
                tabIndex={choice === value || (activeIndex < 0 && idx === 0) ? 0 : -1}
                data-testid={optionTestId}
                data-value={choice}
                onClick={() => {
                  if (!disabled && choice !== value) {
                    haptic("selection");
                    onSelect(choice);
                  }
                }}
                className="relative flex-1 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
              >
                <span className="sr-only">{fullLabel}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
