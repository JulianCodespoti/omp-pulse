import { SmartphoneIcon, XIcon } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { leadsWithCommand } from "../../domain/composer-route";
import {
  deviceBattery, deviceClock, deviceLocation, devicePlatform, formatDeviceContext,
  type DeviceSnapshot, type LocationPrecision,
} from "../../platform/device-context";
import { SwitchRow } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { BottomSheet, SheetFooter } from "../ui/Sheet";

const locations = [
  { value: "off", label: "Off" },
  { value: "approximate", label: "Approx." },
  { value: "precise", label: "Precise" },
] as const;

function DeviceContextEditor({ initial, onClose, onAttach }: {
  initial: DeviceSnapshot | null;
  onClose: () => void;
  onAttach: (snapshot: DeviceSnapshot) => void;
}) {
  const [draft, setDraft] = useState<DeviceSnapshot>(() => initial ?? deviceClock());
  const [locating, setLocating] = useState<LocationPrecision | null>(null);
  const [readingBattery, setReadingBattery] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const request = useRef(0);
  const preview = formatDeviceContext(draft);

  const chooseLocation = async (precision: LocationPrecision | "off") => {
    const ticket = ++request.current;
    setProblem(null);
    setDraft(previous => ({ ...previous, location: undefined }));
    setLocating(precision === "off" ? null : precision);
    if (precision === "off") return;
    try {
      const location = await deviceLocation(precision);
      if (request.current === ticket) setDraft(previous => ({ ...previous, location }));
    } catch (error) {
      if (request.current === ticket) setProblem(error instanceof Error ? error.message : "Location unavailable.");
    } finally {
      if (request.current === ticket) setLocating(null);
    }
  };

  const chooseBattery = async (checked: boolean) => {
    setProblem(null);
    setReadingBattery(checked);
    try {
      const battery = checked ? await deviceBattery() : undefined;
      setDraft(previous => ({ ...previous, battery }));
    } catch {
      setProblem("Battery information isn’t available on this device.");
    } finally {
      setReadingBattery(false);
    }
  };

  return (
    <BottomSheet open onOpenChange={open => { if (!open) onClose(); }} title="Device context" testId="device-context-sheet"
      description="One snapshot, for this message only. Sent details stay in the conversation."
      footer={<SheetFooter>
        <Button type="button" data-testid="device-context-attach" disabled={!preview || !!locating || readingBattery}
          className="min-h-12" onClick={() => onAttach(draft)}>{initial ? "Update snapshot" : "Attach snapshot"}</Button>
      </SheetFooter>}
    >
      <SwitchRow title="Local date and time" checked={!!draft.time} onCheckedChange={on => setDraft({ ...draft, time: on ? deviceClock().time : undefined })} />
      <SwitchRow title="Time zone" checked={!!draft.zone} onCheckedChange={on => setDraft({ ...draft, zone: on ? deviceClock().zone : undefined })} />
      <SwitchRow title="Device platform" checked={!!draft.device} onCheckedChange={on => setDraft({ ...draft, device: on ? devicePlatform() : undefined })} />
      {"getBattery" in navigator ? <SwitchRow title="Battery" checked={readingBattery || !!draft.battery} disabled={readingBattery} onCheckedChange={chooseBattery} /> : null}
      <div className="space-y-2 py-3">
        <p className="text-ui font-medium">Location</p>
        <Segmented aria-label="Location" options={locations} value={locating ?? draft.location?.precision ?? "off"} onChange={chooseLocation} testId="device-context-location" />
        <p role="status" className="text-meta text-muted-foreground">{locating ? "Finding your location…" : "Approximate rounds coordinates to 0.1°. Precise shares up to five decimal places."}</p>
        {problem ? <p role="alert" className="text-meta text-warning">{problem}</p> : null}
      </div>
      <div className="mb-3 rounded-xl bg-surface-1 px-3 pb-3">
        <div className="flex min-h-11 items-center justify-between text-meta font-medium">
          Message preview
          {draft.time ? <button type="button" className="min-h-11 text-primary-text" onClick={() => setDraft({ ...draft, time: deviceClock().time })}>Refresh time</button> : null}
        </div>
        <pre data-testid="device-context-preview" className="whitespace-pre-wrap break-words text-meta text-muted-foreground">{preview || "Select a detail to attach."}</pre>
      </div>
    </BottomSheet>
  );
}

/** Deliberately ephemeral until Send. No location is saved in the draft store,
 * carried across projects or pairings, or supplied to plugins and commands. */
export function useDeviceContext(namespace: string, path: string | null, text: string, disabled: boolean) {
  const [snapshot, setSnapshot] = useState<DeviceSnapshot | null>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    setSnapshot(null);
    setOpen(false);
  }, [namespace, path]);
  const clear = useCallback(() => {
    // A late durable save for the old chat cannot consume a new attachment.
    setSnapshot(current => current === snapshot ? null : current);
  }, [snapshot]);
  const conflict = !!snapshot && leadsWithCommand(text);
  const label = snapshot?.location ? (snapshot.location.precision === "precise" ? "Precise location" : "Approx. location") : "Device context";
  return {
    snapshot, clear, conflict,
    edit: disabled ? undefined : () => setOpen(true),
    chip: snapshot ? (
      <div className="flex items-center gap-2 px-3 pt-1 text-meta" data-testid="device-context-chip">
        <div className="flex min-w-0 items-center rounded-full bg-surface-2">
          <button type="button" className="flex min-h-11 min-w-0 items-center gap-2 pl-3" disabled={disabled} onClick={() => setOpen(true)}>
            <SmartphoneIcon aria-hidden className="size-4 shrink-0" /><span className="truncate">{label}</span>
          </button>
          <button type="button" className="grid size-11 shrink-0 place-items-center" disabled={disabled} aria-label="Remove device context" onClick={clear}><XIcon aria-hidden className="size-4" /></button>
        </div>
        {conflict ? <span role="alert" className="text-warning">Remove context to run a command.</span> : null}
      </div>
    ) : null,
    sheet: open && !disabled ? <DeviceContextEditor initial={snapshot} onClose={() => setOpen(false)} onAttach={next => { setSnapshot(next); setOpen(false); }} /> : null,
  };
}
