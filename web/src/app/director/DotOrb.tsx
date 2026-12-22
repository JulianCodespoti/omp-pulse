import type { JSX } from "react";
import { cn } from "@/lib/utils";
import { getDotAccent, type DotAccentId } from "./director-state";

const SIZE_CLASSES = {
  xs: "size-4",
  sm: "size-5",
  md: "size-6",
  lg: "size-11",
  hero: "size-16",
} as const;

export type DotOrbSize = keyof typeof SIZE_CLASSES;

/**
 * Radiant living orb avatar for Director, modeled on ChatGPT Dot's signature
 * luminous sphere in MainTabBar, NovaSidebar, DotsHeader and DotRoom.
 */
export function DotOrb({
  size = "md",
  working = false,
  accent = "blue",
  className,
}: {
  size?: DotOrbSize;
  working?: boolean;
  accent?: DotAccentId;
  className?: string;
}): JSX.Element {
  const preset = getDotAccent(accent);
  const glowSpread = size === "hero" ? 26 : size === "lg" ? 18 : 10;
  return (
    <span
      aria-hidden
      data-testid="dot-orb"
      data-working={working ? "true" : undefined}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-full",
        SIZE_CLASSES[size],
        className,
      )}
    >
      {working ? (
        <span
          className="dot-orb-pulse pointer-events-none absolute -inset-[3px] rounded-full opacity-75"
          style={{
            background: `radial-gradient(circle, ${preset.orbGlow} 0%, transparent 72%)`,
          }}
        />
      ) : null}
      <span
        className={cn(
          "relative block size-full rounded-full ring-1 ring-inset ring-white/30",
          working && "dot-orb-breathe",
        )}
        style={{
          background: `radial-gradient(circle at 32% 28%, ${preset.orbCore} 0%, ${preset.orbMid} 44%, ${preset.orbEdge} 100%)`,
          boxShadow: `0 0 ${glowSpread}px -2px ${preset.orbGlow}, inset 0 -2px 4px rgba(0, 0, 0, 0.22)`,
        }}
      />
    </span>
  );
}
