"use client";

import { useCallback, useRef, useState, type JSX, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";

export interface DetentOption<T extends string = string> {
  value: T;
  label: string;
  icon?: ReactNode;
}

/**
 * Reusable tactile liquid-capsule detent slider matching `EffortGaugeSlider`
 * (`ChatGPT 1.2026.328`'s `l6p0` capsule rail): continuous luminous fill,
 * 4px snap-stop dots, 28px gliding pill thumb, floating scrub callout,
 * haptics on every stop, and full radiogroup accessibility.
 */
export function DetentSlider<T extends string>({
  label,
  ariaLabel,
  options,
  value,
  onChange,
  disabled = false,
  testId,
  optionTestId,
  headerTrailing,
  showLabels = true,
  className,
}: {
  label?: ReactNode;
  ariaLabel?: string;
  options: readonly DetentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  testId?: string;
  optionTestId?: string;
  headerTrailing?: ReactNode;
  showLabels?: boolean;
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

  const committedIndex = options.findIndex((opt) => opt.value === value);
  const activeIndex = scrub !== null ? scrub.index : committedIndex;
  const activeOption = activeIndex >= 0 ? options[activeIndex] : undefined;
  const maxStep = Math.max(1, options.length - 1);
  const committedRatio = activeIndex >= 0 ? activeIndex / maxStep : 0;
  const visualRatio = scrub !== null
    ? scrub.ratio * 0.72 + (scrub.index / maxStep) * 0.28
    : committedRatio;
  const scrubbing = scrub !== null;

  const metricsFromClientX = useCallback(
    (clientX: number): { index: number; ratio: number } => {
      const el = railRef.current;
      if (!el || options.length === 0) return { index: 0, ratio: 0 };
      const rect = el.getBoundingClientRect();
      const inset = 18;
      const span = Math.max(1, rect.width - inset * 2);
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left - inset) / span));
      const index = Math.round(ratio * (options.length - 1));
      return { index, ratio };
    },
    [options.length],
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
      if (!disabled && commit && chosenIdx >= 0 && chosenIdx < options.length) {
        const next = options[chosenIdx]!.value;
        if (next !== value) onChange(next);
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || options.length === 0) return;
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = committedIndex < 0 ? 0 : committedIndex;
    const next = options[(at + step + options.length) % options.length]!.value;
    if (next !== value) {
      haptic("selection");
      onChange(next);
    }
    const group = event.currentTarget;
    requestAnimationFrame(() => {
      group.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(next)}"]`)?.focus();
    });
  };

  const thumbCenterExpr = `calc(18px + (100% - 36px) * ${visualRatio.toFixed(4)})`;
  const fillWidthExpr = `calc(36px + (100% - 36px) * ${visualRatio.toFixed(4)})`;

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel ?? (typeof label === "string" ? label : undefined)}
      data-testid={testId}
      data-value={activeOption?.value ?? ""}
      onKeyDown={handleKeyDown}
      className={cn("select-none", disabled && "opacity-55", className)}
    >
      {label || headerTrailing ? (
        <div className="flex items-center justify-between gap-2 pb-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-ui text-foreground">
            <span className="truncate">{label}</span>
            {activeOption ? (
              <>
                <span aria-hidden className="text-tertiary">·</span>
                <span className="shrink-0 text-meta text-muted-foreground">{activeOption.label}</span>
              </>
            ) : null}
          </span>
          {headerTrailing}
        </div>
      ) : null}

      <div
        ref={railRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(event) => finishDrag(event, true)}
        onPointerCancel={(event) => finishDrag(event, false)}
        className="relative h-8 min-w-0 touch-none rounded-full bg-surface-2/90 p-[3px] ring-1 ring-inset ring-border-subtle shadow-[inset_0_1px_2px_oklch(0_0_0/0.28)]"
      >
        {scrubbing && activeOption ? (
          <div
            aria-hidden
            className="pointer-events-none absolute bottom-full z-raised mb-2 -translate-x-1/2 whitespace-nowrap rounded-full bg-foreground px-2.5 py-1 text-meta font-semibold text-background shadow-[var(--shadow-float)] animate-in fade-in-0 zoom-in-90 duration-150"
            style={{ left: thumbCenterExpr }}
          >
            {activeOption.label}
          </div>
        ) : null}

        <div aria-hidden className="relative size-full overflow-hidden rounded-full">
          {activeIndex >= 0 ? (
            <span
              className={cn(
                "absolute inset-y-0 left-0 rounded-full",
                !scrubbing && "transition-[width,opacity] duration-[220ms] ease-[cubic-bezier(0.22,1.08,0.36,1)] motion-reduce:transition-none",
              )}
              style={{
                width: fillWidthExpr,
                opacity: Math.max(0.45, Math.min(1, 0.38 + visualRatio * 0.62)),
                backgroundImage:
                  "linear-gradient(90deg, oklch(0.68 0.14 250 / 0.32) 0%, oklch(0.64 0.16 292 / 0.56) 100%)",
              }}
            />
          ) : null}

          {options.map((option, idx) => {
            const stopRatio = idx / maxStep;
            const stopCenter = `calc(18px + (100% - 36px) * ${stopRatio.toFixed(4)})`;
            const passed = activeIndex >= 0 && idx < activeIndex;
            const current = idx === activeIndex;
            return (
              <span
                key={option.value}
                className={cn(
                  "pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition-opacity duration-[var(--dur-fast)]",
                  current ? "opacity-0" : passed ? "bg-foreground/55 opacity-100" : "bg-foreground/22 opacity-100",
                )}
                style={{ left: stopCenter }}
              />
            );
          })}

          {activeIndex >= 0 ? (
            <span
              className={cn(
                "pointer-events-none absolute top-1/2 flex h-[26px] w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-foreground text-background shadow-[0_2px_6px_oklch(0_0_0/0.35),inset_0_1px_0_oklch(1_0_0/0.4)] [&_svg]:size-3.5",
                scrubbing
                  ? "scale-x-[1.12] scale-y-[1.06] transition-transform duration-[180ms] ease-[cubic-bezier(0.22,1.25,0.36,1)]"
                  : "scale-100 transition-[left,transform] duration-[220ms] ease-[cubic-bezier(0.22,1.08,0.36,1)] motion-reduce:transition-none",
              )}
              style={{ left: thumbCenterExpr }}
            >
              {activeOption?.icon ?? <span className="size-1.5 rounded-full bg-background" />}
            </span>
          ) : null}
        </div>

        <div className="absolute inset-x-0 -inset-y-1.5 flex items-stretch">
          {options.map((option, idx) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={option.value === value}
              aria-label={option.label}
              disabled={disabled}
              tabIndex={option.value === value || (activeIndex < 0 && idx === 0) ? 0 : -1}
              data-testid={optionTestId}
              data-value={option.value}
              onClick={() => {
                if (!disabled && option.value !== value) {
                  haptic("selection");
                  onChange(option.value);
                }
              }}
              className="relative flex-1 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
            >
              <span className="sr-only">{option.label}</span>
            </button>
          ))}
        </div>
      </div>

      {showLabels ? (
        <div aria-hidden className="mt-2 grid text-center text-meta" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
          {options.map((option, idx) => (
            <span
              key={option.value}
              className={cn(
                "truncate transition-colors duration-[var(--dur-fast)]",
                idx === activeIndex ? "font-medium text-foreground" : "text-tertiary",
              )}
            >
              {option.label}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
