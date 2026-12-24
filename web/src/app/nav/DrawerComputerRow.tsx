import type { JSX } from "react";
import { ChevronDownIcon, MonitorIcon, MonitorSmartphoneIcon, SmartphoneIcon, WrenchIcon } from "lucide-react";

import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

import { getOmpLocal, isPhoneMode } from "../../platform/local-mode";
import { RunOnSwitcher } from "../RunOnSwitcher";
import { LINK_INDICATOR_LABEL, computerName } from "../session-format";
import { useLinkIndicator } from "../link-hooks";
import { StatusDot } from "../ui/Status";
import { openSettingsPage } from "./panels";

/**
 * "All computers ⌄" or "studio · ● Connected ⌄": whose chats the list below holds. The state is
 * the app's one connection truth, `useLinkIndicator()` (the same indicator Settings shows), so the
 * drawer never disagrees with it. With the chats of several computers it is about the one whose
 * page this is only when that one does not answer; `note` says which others are missing.
 *
 * Tapping opens the switcher whenever another machine is configured — even while this computer is
 * down, with Connection details in the menu, so troubleshooting stays one tap away without
 * trapping the user away from working machines.
 */
export function DrawerComputerRow({ className, note = null }: { className: string; note?: string | null }): JSX.Element {
  const connection = useLinkIndicator().kind;
  const down = connection === "unreachable" || connection === "offline" || connection === "daemon-down";
  const phone = isPhoneMode();
  const own = computerName(window.location.hostname, phone);

  return (
    <RunOnSwitcher
      to="list"
      footer={down ? (
        <DropdownMenuItem
          data-testid="switcher-computer-troubleshoot"
          onClick={() => openSettingsPage("diagnostics")}
        >
          <WrenchIcon aria-hidden className="text-muted-foreground" />
          <span>Connection details</span>
        </DropdownMenuItem>
      ) : undefined}
      trigger={(switchable, _current, all) => {
        const name = all ? "All computers" : own;
        const state = all && down ? `${own}: ${LINK_INDICATOR_LABEL[connection]}` : LINK_INDICATOR_LABEL[connection];
        const Icon = all ? MonitorSmartphoneIcon : phone ? SmartphoneIcon : MonitorIcon;
        return (
          <button
            type="button"
            data-testid="switcher-computer"
            data-state={connection}
            aria-label={`${name}, ${state}${switchable ? ". Switch computer" : down ? ". Connection details" : ""}`}
            className={cn(className, down && "text-danger [&>svg]:text-danger")}
            onClick={() => {
              // When switchable, RunOnSwitcher's DropdownMenuTrigger handles the tap.
              if (switchable) return;
              if (down) openSettingsPage(getOmpLocal() ? "run-on" : "diagnostics");
              else openSettingsPage(getOmpLocal() ? "run-on" : "computer");
            }}
          >
            <Icon className={cn("size-[22px] shrink-0 text-foreground", down && "text-danger")} strokeWidth={1.85} aria-hidden />
            <span className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="flex min-w-0 items-baseline gap-2.5 leading-none">
                <span className="min-w-0 truncate text-[1.25rem] font-medium tracking-[-0.015em] text-foreground">{name}</span>
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[0.8125rem] font-normal text-muted-foreground/85">
                  <StatusDot tone={connection === "ok" ? "success" : connection === "connecting" ? "warning" : "danger"} size={6} />
                  <span className="truncate">{state}</span>
                </span>
              </span>
              {note ? <span data-testid="switcher-missing-note" className="truncate text-[0.8125rem] leading-none font-normal text-muted-foreground/85">{note}</span> : null}
            </span>
            <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground/60" />
          </button>
        );
      }}
    />
  );
}
