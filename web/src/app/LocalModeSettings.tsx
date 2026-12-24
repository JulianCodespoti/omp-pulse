import { useMachineSwitch } from "./use-machine-switch";
import { useEffect, useState } from "react";
import type { JSX, ReactNode } from "react";
import {
  BatteryIcon,
  CheckIcon,
  FolderIcon,
  MonitorIcon,
  PackageIcon,
  PlusIcon,
  PointerIcon,
  RotateCwIcon,
  SettingsIcon,
  SmartphoneIcon,
  XIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { startVisibleInterval } from "@/runtime/visible-interval";

import {
  formatDownloadSize,
  getOmpLocal,
  parseLocalAccess,
  parseLocalState,
  readLocalState,
  switchComputer,
} from "../platform/local-mode";
import type {
  LocalAccess,
  LocalAccessKind,
  LocalMode,
  LocalState,
  OmpLocalBridge,
} from "../platform/local-mode";
import { Notice } from "./ui/Notice";
import { Row, RowGroup, SwitchRow } from "./ui/Row";
import { Segmented } from "./ui/Segmented";
import { ConfirmSheet } from "./ui/Sheet";
import { StatusDot, StatusRing } from "./ui/Status";
import { ErrorNotice } from "./ui/ErrorNotice";
import { IconAction } from "./ui/IconAction";
import { computerName } from "./session-format";

type Tone = "ok" | "busy" | "error" | "idle";

export type LocalRuntime = {
  bridge: OmpLocalBridge;
  state: LocalState;
  access: LocalAccess | null;
  onPhone: boolean;
  switching: boolean;
  switchError: string | null;
  preparing: boolean;
  select: (next: LocalMode) => void;
  tone: Tone;
  status: string;
  /** The Run on row's value: where omp runs, or that it is switching. */
  summary: string;
  /** Opens the one-scan "connect your computer" page; the Settings stack owns it. */
  connect: () => void;
  /** Re-reads the native state now, e.g. right after saving the address. */
  refresh: () => void;
};

/**
 * The Android app's on-phone omp runtime: where omp runs, what it may touch,
 * and which model providers it is signed in to. Null unless the native
 * `OmpLocal` bridge is present and answers this page, so a browser shows
 * none of it. A device that cannot run omp locally still gets the computer
 * address; only the phone/computer choice needs `supported`.
 */
export function useLocalMode(onConnect: () => void): LocalRuntime | null {
  const [bridge] = useState(getOmpLocal);
  const [state, setState] = useState(() => (bridge ? readLocalState(bridge) : null));
  // The mode the user asked for while the runtime is still being prepared.
  const changeMachine = useMachineSwitch();
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [pending, setPending] = useState<LocalMode | null>(null);
  const [access, setAccess] = useState<LocalAccess | null>(null);

  // The native side owns install/start progress; poll it while Settings is open.
  // Each tick is a synchronous JS-bridge call; parsing it into a fresh object
  // re-rendered Settings twice a second even when nothing changed, so only
  // parse and set when the raw JSON differs. Visible-only: the hidden ticks
  // it used to skip now never fire, and showing Settings re-reads at once.
  useEffect(() => {
    if (!bridge) return;
    let lastState: string | null = null;
    let lastAccess: string | null = null;
    const poll = () => {
      const rawState = bridge.state();
      if (rawState !== lastState) {
        lastState = rawState;
        setState(parseLocalState(rawState));
      }
      const rawAccess = bridge.access();
      if (rawAccess !== lastAccess) {
        lastAccess = rawAccess;
        setAccess(parseLocalAccess(rawAccess));
      }
    };
    poll();
    return startVisibleInterval(poll, 500, { tickOnShow: true });
  }, [bridge]);

  // Switching to the phone is two steps: prepare() installs and starts the
  // runtime, and only once it is ready does the mode flip (which reloads).
  useEffect(() => {
    if (!bridge || !pending) return;
    if (pending === "phone" && state?.phase !== "ready") {
      if (state?.phase === "error") setPending(null);
      return;
    }
    changeMachine(() => { bridge.setMode(pending); }, message => {
      setSwitchError(message);
      setPending(null);
    });
  }, [bridge, changeMachine, pending, state?.phase]);

  if (!bridge || !state) return null;

  const onPhone = state.mode === "phone";
  const switching = pending !== null;
  const preparing =
    pending === "phone" &&
    (state.phase === "installing" || state.phase === "starting" || state.phase === "idle");
  const [tone, status]: [Tone, string] =
    state.phase === "error" && state.error
      ? ["error", state.error]
      : preparing
        ? [
            "busy",
            `${state.message || "Preparing"}${state.progress >= 0 ? ` · ${state.progress}%` : "\u2026"}`,
          ]
        : onPhone
          ? ["ok", "Running on this phone"]
          : ["idle", "Running on your computer"];
  return {
    bridge,
    state,
    access,
    onPhone,
    switching,
    switchError,
    preparing,
    tone,
    status,
    summary: preparing ? "Preparing\u2026" : onPhone ? "This phone" : "Computer",
    connect: onConnect,
    refresh: () => setState(readLocalState(bridge)),
    select: (next) => {
      if (switching || (next === state.mode && state.phase !== "error")) return;
      // Computer mode with no address would load nothing: connect one first,
      // which also switches and pairs in the same step.
      if (next === "laptop" && !state.laptopUrl) {
        onConnect();
        return;
      }
      setSwitchError(null);
      setPending(next);
      if (next === "phone") {
        bridge.prepare();
        setState(readLocalState(bridge));
      }
    },
  };
}

/** Settings › Run on. */
export function RunOnSettings({ local }: { local: LocalRuntime }): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        {local.state.supported ? (
          <Segmented
            aria-label="Run on"
            testId="run-on"
            options={[
              { value: "laptop", label: "Computer", disabled: local.switching && local.onPhone },
              { value: "phone", label: "This phone", disabled: local.switching && !local.onPhone },
            ]}
            value={local.preparing ? "phone" : local.state.mode}
            onChange={local.select}
          />
        ) : null}
        {local.switchError ? <ErrorNotice message={local.switchError} /> : null}
        {local.tone === "error" ? (
          <ErrorNotice
            message="Phone setup couldn't finish."
            details={local.state.error}
            action={local.state.supported ? { label: "Retry", icon: RotateCwIcon, onClick: () => local.select("phone") } : undefined}
          />
        ) : local.tone === "busy" ? <StatusLine tone={local.tone}>{local.status}</StatusLine> : null}
        {local.preparing && local.state.progress >= 0 ? (
          <div className="h-0.5 overflow-hidden rounded-full bg-surface-3">
            <div
              className="h-full bg-foreground transition-[width] duration-300"
              style={{ width: `${local.state.progress}%` }}
            />
          </div>
        ) : null}
      </div>
      <Computers local={local} />
    </div>
  );
}

/**
 * Every computer this phone has connected to. A tap switches to it (each
 * keeps its own pairing, so nothing is asked again); the one in use is
 * ticked; the trailing button forgets one. Adding another is the one-scan page.
 */
function Computers({ local }: { local: LocalRuntime }): JSX.Element {
  const { bridge, state } = local;
  const [forgetting, setForgetting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const changeMachine = useMachineSwitch();
  const list = state.computers ?? [];
  const inUse = (url: string) => state.mode === "laptop" && url === state.laptopUrl;
  const use = (url: string) => {
    if (inUse(url) || local.switching) return;
    setError(null);
    changeMachine(() => switchComputer(bridge, url), setError);
  };
  // The saved values are normalized https://host[:port]/app/ URLs.
  const forgetName = forgetting ? computerName(new URL(forgetting).hostname) : "";
  // What a tap on "This phone" costs. Everything else the page says by itself.
  const cost = !local.onPhone && state.supported && state.downloadBytes > 0
    ? `This phone needs a ${formatDownloadSize(state.downloadBytes)} download, once.`
    : undefined;
  return (
    <div className="flex flex-col gap-2">
      <RowGroup title="Computers" testId="computers" footer={cost}>
        {list.map((url) => {
          const { host, hostname } = new URL(url);
          const name = computerName(hostname);
          return (
            // The row switches; the button beside it forgets. Two controls, so
            // neither is nested in the other.
            <div key={url} className="flex items-stretch">
              <Row
                className="min-w-0 flex-1"
                leading={<MonitorIcon />}
                title={name}
                subtitle={host}
                trailing={inUse(url) ? <CheckIcon aria-label="In use" className="size-5 text-foreground" /> : undefined}
                // aria-current without Row's `selected`, whose fill reads as a press.
                aria-current={inUse(url) ? "true" : undefined}
                onClick={() => use(url)}
                testId="computer-row"
              />
              <IconAction Icon={XIcon} label={`Forget ${name}`} className="mr-2.5 self-center" onClick={() => setForgetting(url)} data-testid="forget-computer-button" />
            </div>
          );
        })}
        <Row
          leading={<PlusIcon />}
          title={list.length ? "Add a computer" : "Connect your computer"}
          onClick={local.connect}
          testId="add-computer"
        />
      </RowGroup>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <ConfirmSheet
        open={forgetting !== null}
        onOpenChange={(open) => { if (!open) setForgetting(null); }}
        title={`Forget ${forgetName}?`}
        description="Scan its code again to add it back."
        confirmLabel="Forget"
        tone="danger"
        onConfirm={() => {
          if (forgetting) bridge.forgetComputer(forgetting);
          setForgetting(null);
          local.refresh();
        }}
        testId="forget-computer"
      />
    </div>
  );
}

// Notifications are not here: Settings already has its own Notifications row.
const ACCESS_ROWS: readonly { kind: LocalAccessKind; label: string; icon: ReactNode }[] = [
  { kind: "storage", label: "Files and photos", icon: <FolderIcon /> },
  { kind: "install", label: "Install apps", icon: <PackageIcon /> },
  { kind: "accessibility", label: "Control the screen", icon: <PointerIcon /> },
  { kind: "battery", label: "Run in the background", icon: <BatteryIcon /> },
];

/** Settings › Phone access: what the on-phone agent may touch. */
export function PhoneAccessSettings({ local }: { local: LocalRuntime }): JSX.Element {
  const { bridge, state } = local;
  const phoneTools = state.phoneTools !== false;
  return (
    <div className="flex flex-col gap-6">
      <RowGroup footer={phoneTools ? "In new chats the agent can use your apps, your screen and your files." : "In new chats the agent can only use your files."}>
        <SwitchRow
          leading={<SmartphoneIcon />}
          title="Phone tools"
          testId="phone-tools"
          checked={phoneTools}
          onCheckedChange={(checked) => {
            bridge.setPhoneTools(checked);
            local.refresh();
          }}
        />
      </RowGroup>
      <RowGroup
        title="Android permissions"
        footer={
          local.access?.accessibility
            ? undefined
            : "Controlling the screen is allowed in the app settings."
        }
      >
        {ACCESS_ROWS.map((row) => (
          <Row
            key={row.kind}
            leading={row.icon}
            title={row.label}
            testId={`access-${row.kind}`}
            trailing={local.access?.[row.kind] ? (
              <CheckIcon className="size-4" aria-label="Allowed" />
            ) : <span className="text-primary-text">Allow</span>}
            onClick={!local.access?.[row.kind] ? () => bridge.grant(row.kind) : undefined}
          />
        ))}
        {!local.access?.accessibility ? (
          <Row leading={<SettingsIcon />} title="App settings" onClick={() => bridge.openAppSettings()} />
        ) : null}
      </RowGroup>
    </div>
  );
}

function StatusLine({ tone, children }: { tone: Tone; children: ReactNode }): JSX.Element {
  return (
    <p
      className={cn(
        "flex items-start gap-2 text-meta",
        tone === "error" ? "text-danger" : "text-muted-foreground",
      )}
      aria-live="polite"
    >
      {tone === "idle" ? null : (
        <span className="flex h-[1.125rem] shrink-0 items-center">
          {tone === "busy" ? <StatusRing /> : <StatusDot tone={tone === "ok" ? "success" : "danger"} />}
        </span>
      )}
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}
