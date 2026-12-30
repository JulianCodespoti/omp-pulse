import { useMachineSwitch } from "./use-machine-switch";
import { useEffect, useMemo, useState } from "react";
import type { JSX, ReactNode } from "react";
import { ChevronDownIcon, MonitorIcon, MonitorSmartphoneIcon, SmartphoneIcon } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuChoice,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import { getOmpLocal, keepsPages, parseComputerStatuses, readLocalState, switchComputer } from "../platform/local-mode";
import type { ComputerStatus, LocalState } from "../platform/local-mode";
import { startVisibleInterval } from "../runtime/visible-interval";
import { showToast } from "./Notices";
import { listOnly, useListedAlone } from "./nav/list-scope";
import { computerName } from "./session-format";

type Target = { key: string; name: string; detail: string; phone: boolean; url: string | null; current: boolean };

const STATUS_LABEL: Record<ComputerStatus, string> = { checking: "Checking\u2026", online: "Online", offline: "Offline" };

function safeUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** This phone (once its runtime is installed) and every saved computer. */
function targetsOf(state: LocalState): Target[] {
  const computers = state.computers ?? (state.laptopUrl ? [state.laptopUrl] : []);
  const parsed: { url: string; parsed: URL }[] = [];
  for (const url of computers) {
    const u = safeUrl(url);
    if (u) parsed.push({ url, parsed: u });
  }
  const pageOrigin = typeof window !== "undefined" ? safeUrl(window.location.href)?.origin ?? null : null;
  const laptopOrigin = state.laptopUrl ? safeUrl(state.laptopUrl)?.origin ?? null : null;
  // When this page is served by one of the saved computers (for instance, a
  // dead host whose saved active URL drifted elsewhere), treat this page's
  // origin as current so every other machine stays selectable.
  const pageMatchesSaved = state.mode === "laptop" && pageOrigin !== null
    && parsed.some((entry) => entry.parsed.origin === pageOrigin);

  const list: Target[] = parsed.map(({ url, parsed: u }) => ({
    key: url,
    name: computerName(u.hostname),
    detail: u.host,
    phone: false,
    url,
    current: state.mode === "laptop" && (pageMatchesSaved
      ? u.origin === pageOrigin
      : url === state.laptopUrl || (laptopOrigin !== null && u.origin === laptopOrigin)),
  }));
  if (state.supported && state.installed) {
    list.unshift({ key: "phone", name: "This phone", detail: "omp runs here", phone: true, url: null, current: state.mode === "phone" });
  }
  return list;
}

/**
 * The machines already set up, a tap away. Only in the Android app, and only once there are at
 * least two to choose from. Adding one stays in Settings › Run on. State and reachability are read
 * only while the menu is open, so the screen it is on pays nothing for it.
 *
 * `to` is what a choice is for. "list": whose chats the drawer holds. All of them, or one
 * computer's, which are listed on that computer's page; the app has it ready, so that looks like
 * a list that got shorter. "new": where a new chat starts. Without it: just go there, the way out
 * of a page that cannot be paired.
 *
 * `trigger` swaps the chip for the caller's own control, which is always shown: it is told whether
 * there is anywhere to switch to and what is chosen now, and becomes the menu's trigger when there is — including while
 * the current computer is down, so a failed host never traps the user away from their working
 * machines.
 */
export function RunOnSwitcher({ trigger, footer, to, beforeLeaving, onLeft }: {
  trigger?: (switchable: boolean, current: string, listsAll: boolean) => JSX.Element;
  footer?: ReactNode;
  to?: "list" | "new";
  /** Another computer was chosen, and its page is about to be shown. */
  beforeLeaving?: () => void;
  /** It is on screen, and this one behind it. */
  onLeft?: () => void;
} = {}): JSX.Element | null {
  const [bridge] = useState(getOmpLocal);
  const [state, setState] = useState(() => (bridge ? readLocalState(bridge) : null));
  const [visit, setVisit] = useState(0);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [rawStatuses, setRawStatuses] = useState("{}");
  const statuses = useMemo(() => parseComputerStatuses(rawStatuses), [rawStatuses]);
  const changeMachine = useMachineSwitch();
  const alone = useListedAlone();

  useEffect(() => {
    if (!open || !bridge) return;
    const poll = () => setRawStatuses(bridge.computerStatus(true));
    const onHidden = () => {
      if (document.visibilityState !== "hidden") return;
      bridge.computerStatus(false);
      setRawStatuses("{}");
    };
    poll();
    const stop = startVisibleInterval(poll, 1_000, { tickOnShow: true });
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onHidden);
      bridge.computerStatus(false);
      setRawStatuses("{}");
    };
  }, [open, bridge]);

  const targets = bridge && state ? targetsOf(state) : [];
  const current = targets.find((t) => t.current) ?? targets[0];
  if (!bridge || !state || targets.length < 2) return trigger ? trigger(false, current?.name ?? "", false) : null;
  const listsAll = to === "list" && keepsPages(bridge);

  const pick = (target: Target) => {
    if (switching) return;
    if (target.current) {
      if (!listsAll) return;
      listOnly(window.location.origin);
      setOpen(false);
      return;
    }
    setSwitching(target.key);
    beforeLeaving?.();
    changeMachine(() => {
      if (target.phone) {
        bridge.setMode("phone");
        return;
      }
      if (listsAll) listOnly(target.url);
      return switchComputer(bridge, target.url!, to);
    }, (refusal) => {
      if (listsAll) listOnly(null);
      setSwitching(null);
      showToast(refusal, "error");
    }, () => {
      setSwitching(null);
      setOpen(false);
      // The new computer is on screen. This page no longer draws frames,
      // so the normal exit would play over the next chat opened here.
      setVisit((n) => n + 1);
      onLeft?.();
    }, target.url && to ? { url: target.url, path: to, via: to } : undefined);
  };

  const button = trigger ? trigger(true, current.name, listsAll && !alone) : (
    <button
      type="button"
      data-testid="run-on-switcher"
      aria-label={`Running on ${current.name}. Switch`}
      className="press-bounce flex h-9 min-w-0 max-w-[45%] items-center gap-1.5 rounded-full bg-surface-1 pl-3 pr-2 text-meta text-foreground"
    >
      {current.phone ? <SmartphoneIcon aria-hidden className="size-4 shrink-0" /> : <MonitorIcon aria-hidden className="size-4 shrink-0" />}
      <span className="truncate">{current.name}</span>
      <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  );

  return (
    <DropdownMenu
      key={visit}
      open={open}
      onOpenChange={(next) => {
        if (next) setState(readLocalState(bridge));
        setOpen(next);
      }}
    >
      <DropdownMenuTrigger render={button} />
      <DropdownMenuContent align="start" sideOffset={8} data-testid="run-on-switcher-sheet">
        {listsAll ? (
          <DropdownMenuChoice
            data-testid="run-on-switcher-all"
            icon={<MonitorSmartphoneIcon />}
            title="All computers"
            selected={!alone}
            disabled={switching !== null}
            onClick={() => listOnly(null)}
          />
        ) : null}
        {targets.map((target) => {
          const status = !target.phone && !target.current && target.url ? statuses[target.url] : undefined;
          const subtitle = switching === target.key
            ? "Switching\u2026"
            : status
              ? `${target.detail} \u00b7 ${STATUS_LABEL[status]}`
              : target.detail;
          return (
            <DropdownMenuChoice
              key={target.key}
              data-testid="run-on-switcher-option"
              icon={target.phone ? <SmartphoneIcon /> : <MonitorIcon />}
              title={target.name}
              subtitle={subtitle}
              selected={target.current && (!listsAll || alone)}
              disabled={switching !== null && switching !== target.key}
              // Stays up showing "Switching…" until the choice is on screen.
              closeOnClick={false}
              onClick={() => pick(target)}
            />
          );
        })}
        {footer ? (
          <>
            <DropdownMenuSeparator />
            {footer}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
