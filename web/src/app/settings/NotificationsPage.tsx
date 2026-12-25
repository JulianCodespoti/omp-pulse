import { useCallback, useEffect, useRef, useState } from "react";
import type { JSX, ReactNode } from "react";
import {
  BatteryIcon,
  BellIcon,
  BellOffIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleIcon,
  MessageCircleQuestionMarkIcon,
  MoonIcon,
  RadioIcon,
  SunriseIcon,
  SunsetIcon,
  TriangleAlertIcon,
  Volume2Icon,
} from "lucide-react";

import { Switch } from "@/components/ui/switch";

import { isPhoneMode } from "../../platform/local-mode";
import {
  hasNativeNotificationControls,
  openNativeSettings,
  readNativeNotificationPrefs,
  readNativeNotificationStatus,
  requestNativeNotificationPermission,
  writeNativeNotificationPrefs,
} from "../../platform/native-notifications";
import type { NativeNotificationPrefs, NativeNotificationStatus } from "../../platform/native-notifications";
import { showToast } from "../Notices";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup, RowSkeleton, SwitchRow as SharedSwitchRow } from "../ui/Row";
import { usePushNotifications } from "./use-push-notifications";

type NativeState = { prefs: NativeNotificationPrefs; status: NativeNotificationStatus };
type Fix = "permission" | "settings" | "background" | "battery";
type Summary = { reaching: boolean; text: string; fix?: { label: string; run: Fix } };

/**
 * Whether alerts reach this phone and, when they don't, the single thing to
 * fix first. Ordered by what blocks delivery outright, then what only delays it.
 */
export function summarizeNativeNotifications({ prefs, status }: NativeState): Summary {
  if (!status.paired) return { reaching: false, text: "Pair this phone first" };
  if (status.permission === "ask") {
    return { reaching: false, text: "Not allowed yet", fix: { label: "Allow", run: "permission" } };
  }
  if (status.permission === "blocked") {
    return { reaching: false, text: "Blocked by Android", fix: { label: "Android settings", run: "settings" } };
  }
  if (!prefs.enabled) return { reaching: false, text: "" };
  if (!prefs.background) {
    return {
      reaching: false,
      text: "Only while the app is open",
      fix: { label: "Deliver in the background", run: "background" },
    };
  }
  if (status.batteryUnrestricted === false) {
    return { reaching: false, text: "Android may delay them", fix: { label: "Battery settings", run: "battery" } };
  }
  const phoneMode = isPhoneMode();
  if (status.listener !== "connected") {
    return {
      reaching: false,
      text: phoneMode
        ? "Can\u2019t reach omp on this phone"
        : "Can\u2019t reach your computer",
    };
  }
  return { reaching: true, text: "" };
}

/** The Android shell's switches and health, re-read whenever the app returns from Android settings. */
function useNativeNotifications(active: boolean) {
  const [state, setState] = useState<NativeState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  // A newer read or a local edit supersedes reads still in flight.
  const read = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++read.current;
    try {
      const [prefs, status] = await Promise.all([readNativeNotificationPrefs(), readNativeNotificationStatus()]);
      if (!mounted.current || read.current !== current) return;
      setState({ prefs, status });
      setError(null);
    } catch (cause) {
      if (mounted.current && read.current === current) setError(humanizeDaemonError(cause));
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (!active) return undefined;
    void refresh();
    const onReturn = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [active, refresh]);

  // The edit shows at once; the shell is the source of truth only when it refuses.
  const update = useCallback(
    async (changes: Partial<NativeNotificationPrefs>) => {
      read.current += 1;
      setState((s) => (s ? { ...s, prefs: { ...s.prefs, ...changes } } : s));
      try {
        await writeNativeNotificationPrefs(changes);
        // Background delivery starts or stops the listener, which status reports.
        if ("background" in changes) await refresh();
      } catch {
        showToast("Couldn\u2019t save that change.", "error");
        await refresh();
      }
    },
    [refresh],
  );

  return { state, error, refresh, update };
}

/**
 * Short value for the Settings root and Diagnostics rows: "On", "Off",
 * "Blocked", "Not available" or "Checking…". One read, no polling.
 */
export function useNotificationsStatus(): string {
  const native = hasNativeNotificationControls();
  const nativeState = useNativeNotifications(native);
  const push = usePushNotifications(!native);
  if (!native) return push.label;
  if (nativeState.state) {
    const { prefs, status } = nativeState.state;
    return status.permission !== "granted" ? "Blocked" : prefs.enabled ? "On" : "Off";
  }
  return nativeState.error ? "Not available" : "Checking\u2026";
}

function SwitchRow({
  title,
  subtitle,
  leading,
  checked,
  disabled,
  onChange,
}: {
  title: string;
  subtitle?: ReactNode;
  leading?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}): JSX.Element {
  return (
    <SharedSwitchRow
      leading={leading}
      title={title}
      subtitle={subtitle}
      checked={checked}
      disabled={disabled}
      onCheckedChange={onChange}
    />
  );
}

const toInputValue = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

const showTime = (minutes: number) =>
  new Date(2000, 0, 1, Math.floor(minutes / 60), minutes % 60).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/**
 * The value is text; a transparent native time input covers the row, so a tap
 * opens the system picker with no sheet of our own in between.
 */
function TimeRow({
  leading,
  title,
  label,
  minutes,
  onChange,
}: {
  leading: ReactNode;
  title: string;
  label: string;
  minutes: number;
  onChange: (minutes: number) => void;
}): JSX.Element {
  return (
    <Row
      leading={leading}
      title={title}
      className="focus-within:bg-surface-2"
      trailing={
        <>
          {showTime(minutes)}
          <ChevronsUpDownIcon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
          <input
            type="time"
            aria-label={label}
            value={toInputValue(minutes)}
            onChange={(event) => {
              // A cleared field has no time to save.
              const [hour, minute] = event.target.value.split(":").map(Number);
              if (Number.isFinite(hour) && Number.isFinite(minute)) onChange(hour * 60 + minute);
            }}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
        </>
      }
    />
  );
}

const failedToOpen = () => showToast("Couldn\u2019t open Android settings.", "error");

function AndroidNotifications(): JSX.Element {
  const { state, error, refresh, update } = useNativeNotifications(true);

  if (!state) {
    return error ? (
      <Notice tone="danger" action={{ label: "Retry", onClick: () => void refresh() }}>{error}</Notice>
    ) : (
      <div className="flex flex-col gap-6" aria-busy>
        {[1, 3, 2, 4].map((rows, group) => (
          <RowGroup key={group}>
            {Array.from({ length: rows }, (_, row) => <RowSkeleton key={row} leading />)}
          </RowGroup>
        ))}
      </div>
    );
  }

  const { prefs, status } = state;
  const summary = summarizeNativeNotifications(state);
  const open = (screen: "notifications" | "bubbles" | "battery") => () => void openNativeSettings(screen).catch(failedToOpen);
  const fix = async (run: Fix) => {
    try {
      if (run === "permission") {
        await requestNativeNotificationPermission();
        await refresh();
      } else if (run === "background") {
        await update({ background: true });
      } else {
        await openNativeSettings(run === "battery" ? "battery" : "notifications");
      }
    } catch {
      failedToOpen();
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <RowGroup>
        <SwitchRow
          leading={summary.reaching ? <BellIcon /> : <BellOffIcon />}
          title="Notifications"
          subtitle={summary.text || undefined}
          checked={prefs.enabled}
          onChange={(enabled) => void update({ enabled })}
        />
        {summary.fix ? (
          <Row leading={<TriangleAlertIcon />} title={summary.fix.label} chevron onClick={() => void fix(summary.fix!.run)} />
        ) : null}
      </RowGroup>

      <RowGroup title="Notify me when">
        <SwitchRow
          leading={<CircleCheckIcon />}
          title="An agent finishes"
          checked={prefs.agentEnd}
          disabled={!prefs.enabled}
          onChange={(agentEnd) => void update({ agentEnd })}
        />
        <SwitchRow
          leading={<MessageCircleQuestionMarkIcon />}
          title="An agent needs you"
          checked={prefs.needsInput}
          disabled={!prefs.enabled}
          onChange={(needsInput) => void update({ needsInput })}
        />
        <SwitchRow
          leading={<CircleAlertIcon />}
          title="Something goes wrong"
          checked={prefs.alerts}
          disabled={!prefs.enabled}
          onChange={(alerts) => void update({ alerts })}
        />
      </RowGroup>

      <RowGroup
        footer={
          prefs.quietEnabled && prefs.quietStart === prefs.quietEnd
            ? "Start and end are the same time."
            : undefined
        }
      >
        <SwitchRow
          leading={<MoonIcon />}
          title="Quiet hours"
          checked={prefs.quietEnabled}
          onChange={(quietEnabled) => void update({ quietEnabled })}
        />
        {prefs.quietEnabled ? (
          <>
            <TimeRow leading={<SunsetIcon />} title="From" label="Quiet hours start" minutes={prefs.quietStart} onChange={(quietStart) => void update({ quietStart })} />
            <TimeRow leading={<SunriseIcon />} title="Until" label="Quiet hours end" minutes={prefs.quietEnd} onChange={(quietEnd) => void update({ quietEnd })} />
          </>
        ) : null}
      </RowGroup>

      <RowGroup aria-label="Delivery">
        <SwitchRow
          leading={<RadioIcon />}
          title="Background delivery"
          checked={prefs.background}
          onChange={(background) => void update({ background })}
        />
        {status.bubbles === "unsupported" ? null : (
          <Row
            leading={<MessageCircleIcon />}
            title="Bubbles"
            trailing={status.bubbles === "on" ? "On" : "Off"}
            chevron
            onClick={open("bubbles")}
          />
        )}
        <Row
          leading={<BatteryIcon />}
          title="Battery"
          trailing={status.batteryUnrestricted === undefined ? undefined : status.batteryUnrestricted ? "Unrestricted" : "Restricted"}
          chevron
          onClick={open("battery")}
        />
        <Row leading={<Volume2Icon />} title="Sound and vibration" chevron onClick={open("notifications")} />
      </RowGroup>
    </div>
  );
}

function BrowserNotifications(): JSX.Element {
  const push = usePushNotifications();
  const canToggle = push.supported && !push.denied;
  return (
    <div className="flex flex-col gap-6">
      <RowGroup>
        <Row
          leading={push.checked ? <BellIcon /> : <BellOffIcon />}
          title="Notifications"
          subtitle={push.subtitle || undefined}
          trailing={
            // No switch when it cannot do anything: a disabled toggle beside
            // "blocked" reads as a control to try. The subtitle says why.
            canToggle ? (
              <Switch
                checked={push.checked}
                disabled={push.busy}
                onCheckedChange={(checked) => void push.toggle(checked)}
                aria-label="Notifications"
              />
            ) : undefined
          }
        />
      </RowGroup>
      {push.denied ? (
        <Notice tone="warning" action={{ label: "Retry", onClick: () => void push.refresh() }}>
          Allow them in your browser’s settings
        </Notice>
      ) : null}
      {push.error ? (
        <Notice tone="danger" action={{ label: "Retry", onClick: () => void push.refresh() }}>
          {push.error}
        </Notice>
      ) : null}
    </div>
  );
}

/** Settings › Notifications: the Android shell's own switches there, web push in a browser. */
export function NotificationsPage(): JSX.Element {
  return hasNativeNotificationControls() ? <AndroidNotifications /> : <BrowserNotifications />;
}
