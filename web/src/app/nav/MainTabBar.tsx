import { MessageSquareIcon, PlusIcon } from "lucide-react";
import { haptic } from "../../platform/haptic";
import { track } from "../../platform/telemetry";
import { useDirector } from "../director/DirectorScope";
import { DirectorMark } from "../director/DirectorMark";
import { WorkingSet, type Workspace } from "./WorkingSet";

export type MainTab = "chats" | "director";

export interface MainTabBarProps {
  activeTab: MainTab;
  workspace: Workspace;
  onNewChat?: () => void;
  onSelectChats: () => void;
  onSelectDirector: () => void;
}

/** Keep the destination in the same thumb position on both sides of a switch. */
export function MainTabBar({ activeTab, workspace, onNewChat, onSelectChats, onSelectDirector }: MainTabBarProps) {
  const director = useDirector();
  const back = activeTab === "director";
  return (
    <nav aria-label="Open chats" data-testid="main-tab-bar" data-swipe-ignore
      className="flex h-11 min-w-0 items-stretch gap-1"
      onMouseDown={event => event.preventDefault()}>
      {onNewChat && (
        <button type="button" data-testid="tab-new-chat" aria-label="New chat"
          className="flex size-11 shrink-0 items-center justify-center rounded-xl text-primary-text outline-none active:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => { haptic("light"); onNewChat(); }}>
          <PlusIcon aria-hidden className="size-7 rounded-full bg-primary/15 p-1" />
        </button>
      )}
      <WorkingSet {...workspace} />
      <button type="button" data-testid={back ? "tab-chats" : "tab-director"}
        aria-label={back ? "Return to chats" : "Open Director"}
        className="relative ml-auto flex size-11 shrink-0 items-center justify-center rounded-xl text-primary-text outline-none before:absolute before:left-0 before:h-5 before:border-l before:border-hairline active:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => {
          haptic("light");
          if (back) {
            if (!director?.goBack()) onSelectChats();
          } else {
            track("nav.select", { via: "director-tab" });
            if (director) director.open();
            else onSelectDirector();
          }
        }}>
        {back ? <MessageSquareIcon aria-hidden size={21} /> : <DirectorMark className="w-6" working={Boolean(director?.working)} />}
      </button>
    </nav>
  );
}
