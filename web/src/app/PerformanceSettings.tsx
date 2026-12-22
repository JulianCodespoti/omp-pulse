import { GaugeIcon, LeafIcon, SparklesIcon, ZapIcon } from "lucide-react";
import { useState, useSyncExternalStore, type JSX, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { copyText } from "../platform/clipboard";
import { captureState, clearCapture, startCapture, stopCapture, subscribeCapture } from "../platform/friction";

import {
  PERFORMANCE_MODES,
  setPerformanceMode,
  usePerformance,
  type PerformanceLevel,
  type PerformanceMode,
} from "../platform/performance";
import { DetentSlider, type DetentOption } from "./ui/DetentSlider";
import { RowGroup } from "./ui/Row";

const MODE_ICON: Record<PerformanceMode, ReactNode> = {
  auto: <SparklesIcon aria-hidden />,
  saver: <LeafIcon aria-hidden />,
  balanced: <GaugeIcon aria-hidden />,
  max: <ZapIcon aria-hidden />,
};

const LEVEL_LABEL: Record<PerformanceLevel, string> = {
  saver: "Saver",
  balanced: "Balanced",
  max: "Max",
};

const OPTIONS: readonly DetentOption<PerformanceMode>[] = PERFORMANCE_MODES.map((choice) => ({
  value: choice.value,
  label: choice.label,
  icon: MODE_ICON[choice.value],
}));

export function PerformanceSettings(): JSX.Element {
  const state = usePerformance();
  const capture = useSyncExternalStore(subscribeCapture, captureState);
  const [copied, setCopied] = useState<boolean | null>(null);

  return (
    <div className="flex flex-col gap-6" data-testid="performance-settings">
      <RowGroup inset>
        <div className="px-4 py-4">
          <DetentSlider
            label="Mode"
            ariaLabel="Performance"
            testId="performance-mode"
            options={OPTIONS}
            value={state.mode}
            onChange={setPerformanceMode}
            headerTrailing={
              state.mode === "auto" ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-2.5 py-0.5 text-meta text-muted-foreground">
                  <span aria-hidden className="size-1.5 rounded-full bg-dot-success" />
                  {LEVEL_LABEL[state.level]}
                </span>
              ) : null
            }
          />
        </div>
      </RowGroup>
      <RowGroup inset title="Responsiveness">
        <div className="flex flex-col gap-3 p-4 text-meta">
          <p className="text-muted-foreground">Record frame times, input delays and layout changes for up to 30 seconds. No text or screenshots. The report stays in memory on this device until you clear it or reload.</p>
          <div role="status">
            {capture === "recording" ? "Recording. Go back to the app and repeat the action that felt slow." : capture ? (
              <dl className="grid grid-cols-[1fr_auto] gap-2 tabular-nums">
                <dt>Frame interval, p95</dt><dd>{capture.frameP95Ms === null ? "No frames" : capture.frameP95Ms + " ms"}</dd>
                <dt>Input to next frame, p95</dt><dd>{capture.inputToFrameP95Ms === null ? "No input" : capture.inputToFrameP95Ms + " ms"}</dd>
              </dl>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {capture === "recording" ? <Button data-testid="capture-stop" onClick={stopCapture}>Stop recording</Button>
              : capture ? <Button data-testid="capture-copy" onClick={async () => {
                const ok = await copyText(JSON.stringify(capture), undefined, () => captureState() === capture);
                if (captureState() === capture) setCopied(ok);
              }}>{copied ? "Copied" : "Copy report"}</Button>
                : <Button data-testid="capture-start" onClick={() => { setCopied(null); startCapture(); }}>Record for 30 seconds</Button>}
            {capture && <Button data-testid="capture-clear" variant="secondary" onClick={clearCapture}>Clear</Button>}
          </div>
          {capture && copied === false && <p role="alert">Couldn’t copy the report. Check clipboard access and try again.</p>}
        </div>
      </RowGroup>
    </div>
  );
}
