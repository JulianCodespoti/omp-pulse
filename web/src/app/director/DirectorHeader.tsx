import { LayersIcon, MenuIcon } from "lucide-react";
import { useEffect, useId, useRef, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { selectSessionTurn, type OmpStoreApi } from "../../runtime/omp-store";
import { openSwitcher } from "../nav/panels";
import { NeedsYouDot } from "../sessions/NeedsYouDot";
import { useStoreValue } from "../store-hooks";
import { useDirector } from "./DirectorScope";
import { DotOrb } from "./DotOrb";
import { fleetSubtitle, getDotAccent } from "./director-state";

export interface DirectorHeaderProps {
  sessionPath: string | null;
  store: OmpStoreApi;
  controller?: OmpSessionController;
  /** Optional current live step label when Director is working (e.g. "Checking chats…"). */
  activeStep?: string | null;
  onOpenProfile: () => void;
  onOpenFleet: () => void;
}

/**
 * ChatGPT 1.2026.335 DotsHeader / DotsHeaderName (fm40.java + rl40.java + vl40.java):
 * Left Menu button, centered floating elevated frosted pill with the live Dot orb,
 * bold "Director" name and animated WorkingSubtitle / fleet status, and a quiet
 * right-hand Fleet button showing active/awaiting chats.
 */
export function DirectorHeader({
  sessionPath,
  store,
  controller,
  activeStep,
  onOpenProfile,
  onOpenFleet,
}: DirectorHeaderProps): JSX.Element {
  const director = useDirector();
  const working = useStoreValue(store, (s) =>
    sessionPath ? selectSessionTurn(s, sessionPath) === "running" : false,
  );
  const accent = director?.accent ?? "blue";
  const preset = getDotAccent(accent);
  const fleet = director?.fleet ?? { total: 0, running: 0, awaiting: 0 };
  const subtitle = fleetSubtitle(fleet, working, activeStep);
  const needsYouHint = useId();
  const topFadeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const fade = topFadeRef.current;
    const scroller =
      fade?.closest("main")?.querySelector<HTMLElement>(".chat-scroll") ??
      document.querySelector<HTMLElement>(".chat-scroll");
    if (!fade || !scroller) return;
    const update = () => {
      const alpha = Math.min(1, Math.max(0, (scroller.scrollTop * 2) / 44));
      fade.style.opacity = String(alpha);
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    return () => scroller.removeEventListener("scroll", update);
  }, [sessionPath]);

  const fleetBadgeCount = fleet.awaiting > 0 ? fleet.awaiting : fleet.running;
  const fleetBadgeTone = fleet.awaiting > 0 ? "warning" : fleet.running > 0 ? "running" : null;
  const headerButton =
    "pointer-events-auto relative size-[44px] shrink-0 rounded-full text-foreground transition-transform duration-[var(--dur-fast)] active:scale-[0.94] after:absolute after:inset-0 after:content-[''] motion-reduce:transition-none";

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-sticky pt-[env(safe-area-inset-top)]">
      {/* Subtle Dot room ambient glow at the top edge, tinted by the chosen Dot accent. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 -z-20 h-[calc(env(safe-area-inset-top)+7rem)]"
        style={{
          background: `radial-gradient(ellipse 75% 100% at 50% 0%, ${preset.ambient} 0%, transparent 78%)`,
        }}
      />
      <div
        ref={topFadeRef}
        aria-hidden
        className="absolute inset-x-0 top-0 -z-10 h-[calc(env(safe-area-inset-top)+5.5rem)] bg-background transition-opacity duration-[var(--dur-fast)] motion-reduce:transition-none"
        style={{
          maskImage:
            "linear-gradient(to top, #0000 0%, #0000001a 8%, #00000066 16%, #000000d9 28%, #000 36%, #000 100%)",
        }}
      />
      <header
        data-testid="director-header"
        className="relative flex h-16 items-center justify-between gap-2 pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))]"
      >
        <Button
          aria-label="Open sessions"
          aria-describedby={needsYouHint}
          data-testid="session-back"
          className={headerButton}
          onClick={openSwitcher}
          size="icon"
          type="button"
          variant="ghost"
        >
          <MenuIcon className="size-[22px]" strokeWidth={1.9} aria-hidden />
          {controller ? (
            <NeedsYouDot controller={controller} currentPath={sessionPath} hintId={needsYouHint} />
          ) : null}
        </Button>

        {/* Centered floating frosted pill (ChatGPT DotsHeaderName: min-h 40dp, pill, 90% surface, soft elevation). */}
        <div className="flex min-w-0 flex-1 justify-center">
          <button
            type="button"
            data-testid="director-header-pill"
            aria-label={`Director, ${subtitle}. Open Director settings`}
            onClick={() => {
              haptic("light");
              onOpenProfile();
            }}
            className="pressable pointer-events-auto flex min-h-[42px] max-w-[16rem] items-center gap-2.5 rounded-full bg-surface-1/90 px-3.5 py-1.5 text-left backdrop-blur-md ring-1 ring-inset ring-border-subtle shadow-[0_10px_30px_-10px_oklch(0_0_0/0.45)] outline-none transition-transform duration-[var(--dur-fast)] active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          >
            <DotOrb size="md" accent={accent} working={working} />
            <span className="flex min-w-0 flex-col leading-tight">
              <span
                data-testid="chat-heading"
                className="truncate text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground"
              >
                Director
              </span>
              <span
                key={subtitle}
                data-testid="director-header-subtitle"
                className="step-crossfade flex min-w-0 items-center gap-1.5 text-[0.75rem] leading-tight text-muted-foreground"
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    working && "animate-pulse",
                    fleet.awaiting > 0 && !working && "bg-warning",
                  )}
                  style={
                    working || fleet.awaiting === 0
                      ? { backgroundColor: preset.accent }
                      : undefined
                  }
                />
                <span className="truncate">{subtitle}</span>
              </span>
            </span>
          </button>
        </div>

        <Button
          aria-label={
            fleet.awaiting > 0
              ? `Active chats, ${fleet.awaiting} awaiting input`
              : fleet.running > 0
                ? `Active chats, ${fleet.running} running`
                : "Active chats"
          }
          data-testid="director-fleet-button"
          className={headerButton}
          onClick={() => {
            haptic("light");
            onOpenFleet();
          }}
          size="icon"
          type="button"
          variant="ghost"
        >
          <LayersIcon className="size-5" strokeWidth={1.9} aria-hidden />
          {fleetBadgeTone && fleetBadgeCount > 0 ? (
            <span
              aria-hidden
              data-testid="director-fleet-badge"
              data-tone={fleetBadgeTone}
              className={cn(
                "absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.6875rem] font-semibold leading-none tabular-nums ring-1 ring-background/85",
                fleetBadgeTone === "warning"
                  ? "bg-warning text-warning-foreground"
                  : "text-white",
              )}
              style={fleetBadgeTone === "running" ? { backgroundColor: preset.accent } : undefined}
            >
              {fleetBadgeCount}
            </span>
          ) : null}
        </Button>
      </header>
    </div>
  );
}
