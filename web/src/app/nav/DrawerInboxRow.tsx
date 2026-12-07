import { BellIcon } from "lucide-react";
import type { JSX } from "react";

import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { useInbox } from "../inbox/use-inbox";
import { openInbox } from "./panels";

/** "Inbox" with how many notifications this device has not read, beside the other drawer shortcuts. */
export function DrawerInboxRow({ controller, className }: { controller: OmpSessionController; className: string }): JSX.Element {
  const { unread } = useInbox(controller);
  return (
    <button
      type="button"
      data-testid="switcher-inbox"
      data-unread={unread}
      aria-label={unread > 0 ? `Inbox, ${unread} unread` : "Inbox"}
      className={className}
      onClick={openInbox}
    >
      <BellIcon aria-hidden className="size-[22px] shrink-0 text-foreground" strokeWidth={1.85} />
      <span className="min-w-0 flex-1 truncate">Inbox</span>
      {unread > 0 ? (
        <span
          data-testid="switcher-inbox-count"
          aria-hidden
          className="min-w-6 shrink-0 rounded-full bg-primary px-2 py-0.5 text-center text-meta font-semibold tabular-nums text-primary-foreground"
        >
          {unread > 99 ? "99+" : unread}
        </span>
      ) : null}
    </button>
  );
}
