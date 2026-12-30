import { WorkingSet, type Workspace } from "./WorkingSet";
import { track } from "../../platform/telemetry";
import { MessageSquareIcon } from "lucide-react";
import type { JSX } from "react";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { useDirector } from "../director/DirectorScope";
import { DirectorMark } from "../director/DirectorMark";

export type MainTab = "chats" | "director";

export interface MainTabBarProps {
  activeTab: MainTab;
  workspace?: Workspace;
  /** Hide completely while virtual keyboard is open so typing keeps full height. */
  hidden?: boolean;
  onSelectChats: () => void;
  onSelectDirector: () => void;
}

/** The bar's whole height: its row, its top border and the home indicator's space. */
export const MAIN_TAB_BAR_HEIGHT = "calc(55px + env(safe-area-inset-bottom))";

/** Bottom navigation bar: Chats and Director, hidden while the keyboard is up. */
export function MainTabBar({
  activeTab,
  workspace,
  hidden = false,
  onSelectChats,
  onSelectDirector,
}: MainTabBarProps): JSX.Element | null {
  const director = useDirector();
  if (hidden) return null;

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
      <div className="mx-auto flex h-[54px] max-w-5xl items-center justify-around gap-1 px-1 [&:has([data-testid=working-set])>button]:flex-none">
        <button
          type="button"
          data-testid="tab-chats"
          aria-current={activeTab === "chats" ? "page" : undefined}
          className={tabClass(activeTab === "chats")}
          onClick={() => {
            haptic("light");
            if (activeTab === "director" && director?.goBack()) return;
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

        {workspace ? <WorkingSet {...workspace} /> : null}
        <button
          type="button"
          data-testid="tab-director"
          aria-current={activeTab === "director" ? "page" : undefined}
          className={tabClass(activeTab === "director")}
          onClick={() => {
            haptic("light");
            track("nav.select", { via: "director-tab" });
            if (director) director.open();
            else onSelectDirector();
          }}
        >
          <DirectorMark
            className={cn("h-[22px] w-7", activeTab === "director" && "stroke-[27]")}
            working={Boolean(director?.working)}
          />
          <span className={cn("text-[11px] leading-none", activeTab === "director" ? "font-semibold" : "font-medium")}>
            Director
          </span>
        </button>
      </div>
    </nav>
  );
}
