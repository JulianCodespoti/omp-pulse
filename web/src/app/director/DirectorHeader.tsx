import { MenuIcon } from "lucide-react";
import { useEffect, useId, useRef, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { haptic } from "@/platform/haptic";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { selectSessionTurn, type OmpStoreApi } from "../../runtime/omp-store";
import { openSwitcher } from "../nav/panels";
import { NeedsYouDot } from "../sessions/NeedsYouDot";
import { useStoreValue } from "../store-hooks";
import { DirectorMark } from "./DirectorMark";

export interface DirectorHeaderProps {
  sessionPath: string | null;
  store: OmpStoreApi;
  controller?: OmpSessionController;
  /** Optional current live step label when Director is working (e.g. "Checking chats…"). */
  activeStep?: string | null;
  /** How the chats stand is on screen, so the menu need not say it as well. */
  standingShown: boolean;
  onOpenProfile: () => void;
}

/**
 * Director's header, after ChatGPT's: the menu, and a floating pill that names
 * Director and, while it works, says what it is doing.
 */
export function DirectorHeader({
  sessionPath,
  store,
  controller,
  activeStep,
  standingShown,
  onOpenProfile,
}: DirectorHeaderProps): JSX.Element {
  const working = useStoreValue(store, (s) =>
    sessionPath ? selectSessionTurn(s, sessionPath) === "running" : false,
  );
  const doing = working ? activeStep?.trim() || "Thinking…" : null;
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

  const headerButton =
    "pointer-events-auto relative size-[44px] shrink-0 rounded-full text-foreground transition-transform duration-[var(--dur-fast)] active:scale-[0.94] after:absolute after:inset-0 after:content-[''] motion-reduce:transition-none";

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-sticky pt-[env(safe-area-inset-top)]">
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
        className="relative grid h-16 grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-2 pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))]"
      >
        <Button
          aria-label="Open chats"
          aria-describedby={needsYouHint}
          data-testid="session-back"
          className={headerButton}
          onClick={openSwitcher}
          size="icon"
          type="button"
          variant="ghost"
        >
          <MenuIcon className="size-[22px]" strokeWidth={1.9} aria-hidden />
          {controller && !standingShown ? (
            <NeedsYouDot controller={controller} currentPath={sessionPath} hintId={needsYouHint} />
          ) : null}
        </Button>

        {/* Centered floating frosted pill (ChatGPT DotsHeaderName: min-h 40dp, pill, 90% surface, soft elevation). */}
        <div className="flex min-w-0 justify-center">
          <button
            type="button"
            data-testid="director-header-pill"
            aria-label={`Director${doing ? `, ${doing}` : ""}. Open Director settings`}
            onClick={() => {
              haptic("light");
              onOpenProfile();
            }}
            className="pressable pointer-events-auto flex min-h-11 max-w-[16rem] items-center gap-2.5 rounded-full bg-surface-1/90 px-3.5 py-1.5 text-left backdrop-blur-md ring-1 ring-inset ring-border-subtle shadow-[0_10px_30px_-10px_oklch(0_0_0/0.45)] outline-none transition-transform duration-[var(--dur-fast)] active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          >
            <DirectorMark working={working} className="w-8 text-primary-text" />
            <span className="flex min-w-0 flex-col leading-tight">
              <span
                data-testid="chat-heading"
                className="truncate text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground"
              >
                Director
              </span>
              {doing ? (
                <span
                  key={doing}
                  data-testid="director-header-subtitle"
                  className="step-crossfade truncate text-[0.75rem] leading-tight text-muted-foreground"
                >
                  {doing}
                </span>
              ) : null}
            </span>
          </button>
        </div>
      </header>
    </div>
  );
}
