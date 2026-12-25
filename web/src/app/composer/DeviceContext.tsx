import { BatteryMediumIcon, ClockIcon, GlobeIcon, RefreshCwIcon, SmartphoneIcon, XIcon } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { leadsWithCommand } from "../../domain/composer-route";
import {
  deviceBattery, deviceClock, deviceLocation, devicePlatform, formatDeviceContext,
  type DeviceSnapshot, type LocationPrecision,
} from "../../platform/device-context";
import { IconAction } from "../ui/IconAction";
import { RowGroup, SwitchRow } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { BottomSheet, SectionLabel, SheetFooter } from "../ui/Sheet";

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
      if (request.current === ticket) setProblem(error instanceof Error ? error.message : "Couldn’t find your location");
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
      setProblem("This device won’t share its battery level");
    } finally {
      setReadingBattery(false);
    }
  };

  return (
    <BottomSheet open onOpenChange={open => { if (!open) onClose(); }} title="Device context" testId="device-context-sheet"
      description="For this message only"
      footer={<SheetFooter>
        <Button type="button" data-testid="device-context-attach" disabled={!preview || !!locating || readingBattery}
          variant="primary" className="w-full" onClick={() => onAttach(draft)}>{initial ? "Update" : "Attach"}</Button>
      </SheetFooter>}
    >
      <div className="space-y-6">
        <RowGroup>
          <SwitchRow leading={<ClockIcon />} title="Date and time" checked={!!draft.time} onCheckedChange={on => setDraft({ ...draft, time: on ? deviceClock().time : undefined })} />
          <SwitchRow leading={<GlobeIcon />} title="Time zone" checked={!!draft.zone} onCheckedChange={on => setDraft({ ...draft, zone: on ? deviceClock().zone : undefined })} />
          <SwitchRow leading={<SmartphoneIcon />} title="Device" checked={!!draft.device} onCheckedChange={on => setDraft({ ...draft, device: on ? devicePlatform() : undefined })} />
          {"getBattery" in navigator ? <SwitchRow leading={<BatteryMediumIcon />} title="Battery" checked={readingBattery || !!draft.battery} disabled={readingBattery} onCheckedChange={chooseBattery} /> : null}
        </RowGroup>
        <div>
          <SectionLabel>Location</SectionLabel>
          <Segmented aria-label="Location" options={locations} value={locating ?? draft.location?.precision ?? "off"} onChange={chooseLocation} testId="device-context-location" />
          <p role="status" className="px-4 pt-2 text-note text-tertiary">{locating ? "Finding your location…" : draft.location?.precision === "approximate" ? "Within about 10 km" : null}</p>
          {problem ? <p role="alert" className="px-4 text-note text-warning">{problem}</p> : null}
        </div>
        <RowGroup title={
          <span className="flex min-h-8 items-center justify-between">
            What omp gets
            {draft.time ? <IconAction Icon={RefreshCwIcon} label="Refresh time" onClick={() => setDraft({ ...draft, time: deviceClock().time })} /> : null}
          </span>
        }>
          <pre data-testid="device-context-preview" className="whitespace-pre-wrap break-words px-4 py-3 font-sans text-note text-muted-foreground">{preview || "Nothing yet"}</pre>
        </RowGroup>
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
        <div className="flex min-w-0 items-center rounded-full bg-surface-3">
          <button type="button" className="flex min-h-11 min-w-0 items-center gap-2 pl-3" disabled={disabled} onClick={() => setOpen(true)}>
            <SmartphoneIcon aria-hidden className="size-4 shrink-0" /><span className="truncate">{label}</span>
          </button>
          <button type="button" className="grid size-11 shrink-0 place-items-center" disabled={disabled} aria-label="Remove device context" onClick={clear}><XIcon aria-hidden className="size-4" /></button>
        </div>
        {conflict ? <span role="alert" className="text-warning">Remove this to run a command</span> : null}
      </div>
    ) : null,
    sheet: open && !disabled ? <DeviceContextEditor initial={snapshot} onClose={() => setOpen(false)} onAttach={next => { setSnapshot(next); setOpen(false); }} /> : null,
  };
}
