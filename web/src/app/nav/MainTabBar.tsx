import { CheckCheckIcon, MessageSquareIcon } from "lucide-react";
import type { JSX } from "react";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { useDirector } from "../director/DirectorScope";
import { DotOrb } from "../director/DotOrb";
import { getDotAccent } from "../director/director-state";
import { useToCheck } from "../check/use-to-check";
import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { openToCheck } from "./panels";

export type MainTab = "chats" | "director";

export interface MainTabBarProps {
  controller: OmpSessionController;
  activeTab: MainTab;
  /** Hide completely while virtual keyboard is open so typing keeps full height. */
  hidden?: boolean;
  onSelectChats: () => void;
  onSelectDirector: () => void;
}

/** The bar's whole height: its row, its top border and the home indicator's space. */
export const MAIN_TAB_BAR_HEIGHT = "calc(55px + env(safe-area-inset-bottom))";

/**
 * Bottom navigation bar: compact 54dp dock with Chats, To check (finished work
 * nobody has approved) and Director (live Dot orb), hidden automatically when
 * the keyboard is up.
 */
export function MainTabBar({
  controller,
  activeTab,
  hidden = false,
  onSelectChats,
  onSelectDirector,
}: MainTabBarProps): JSX.Element | null {
  const director = useDirector();
  const waiting = useToCheck(controller).length;
  if (hidden) return null;

  const accent = director?.accent ?? "blue";
  const preset = getDotAccent(accent);
  const directorWorking = Boolean(director?.working);

  const tabClass = (active: boolean) =>
    cn(
      "pressable relative flex h-[52px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-2 outline-none transition-[color,transform] duration-[var(--dur-fast)] active:scale-[0.94] focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
      active ? "text-foreground" : "text-muted-foreground hover:text-foreground/80",
    );

  return (
    <nav
      aria-label="Primary navigation"
      data-testid="main-tab-bar"
      className="relative z-raised shrink-0 border-t border-hairline/70 bg-background/95 backdrop-blur-md pb-[env(safe-area-inset-bottom)]"
    >
      <div className="mx-auto flex h-[54px] max-w-[22rem] items-center justify-around px-3">
        <button
          type="button"
          data-testid="tab-chats"
          aria-current={activeTab === "chats" ? "page" : undefined}
          className={tabClass(activeTab === "chats")}
          onClick={() => {
            haptic("light");
            onSelectChats();
          }}
        >
          <MessageSquareIcon
            aria-hidden
            className="size-[22px]"
            strokeWidth={activeTab === "chats" ? 2.2 : 1.75}
          />
          <span className={cn("text-[11px] leading-none", activeTab === "chats" ? "font-semibold" : "font-medium")}>
            Chats
          </span>
        </button>

        <button
          type="button"
          data-testid="tab-to-check"
          aria-label={waiting ? `To check, ${waiting} finished` : "To check"}
          className={tabClass(false)}
          onClick={() => {
            haptic("light");
            openToCheck();
          }}
        >
          <span className="relative">
            <CheckCheckIcon aria-hidden className="size-[22px]" strokeWidth={1.75} />
            {waiting ? (
              <span
                aria-hidden
                data-testid="to-check-count"
                className="absolute -right-3 -top-1.5 min-w-[17px] rounded-full bg-primary px-1 text-center text-[10px] font-semibold leading-[17px] tabular-nums text-primary-foreground"
              >
                {waiting > 99 ? "99+" : waiting}
              </span>
            ) : null}
          </span>
          <span className="text-[11px] font-medium leading-none">To check</span>
        </button>

        <button
          type="button"
          data-testid="tab-director"
          aria-current={activeTab === "director" ? "page" : undefined}
          className={tabClass(activeTab === "director")}
          style={activeTab === "director" ? { color: preset.accent } : undefined}
          onClick={() => {
            haptic("light");
            if (director) director.open();
            else onSelectDirector();
          }}
        >
          <span className="relative flex size-[24px] items-center justify-center">
            <DotOrb
              size="md"
              accent={accent}
              working={directorWorking}
              className={cn(
                "transition-transform duration-[var(--dur-fast)]",
                activeTab === "director" ? "scale-105" : "opacity-85",
              )}
            />
          </span>
          <span className={cn("text-[11px] leading-none", activeTab === "director" ? "font-semibold" : "font-medium")}>
            Director
          </span>
        </button>
      </div>
    </nav>
  );
}
