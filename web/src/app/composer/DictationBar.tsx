"use client";

import { CheckIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import type { UseDictationReturn } from "./use-dictation";

// More bars than any phone row fits: the container clips the oldest on the left.
const WAVE_BARS = 40;
const WAVE_TICK_MS = 80;

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/** ChatGPT 1.2026.328's `DictationProgressRing`: compact circular progress around the recording timer. */
function DictationProgressRing({ progress, nearLimit }: { progress: number; nearLimit: boolean }) {
  const clamped = Math.max(0, Math.min(1, progress));
  const r = 7;
  const circumference = 2 * Math.PI * r;
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden
      data-testid="dictation-progress-ring"
      className={cn("shrink-0 -rotate-90", nearLimit ? "text-warning" : "text-foreground")}
    >
      <circle cx="9" cy="9" r={r} stroke="currentColor" strokeOpacity="0.2" strokeWidth="2" />
      <circle
        cx="9"
        cy="9"
        r={r}
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - clamped)}
        className="transition-[stroke-dashoffset] duration-150 motion-reduce:transition-none"
      />
    </svg>
  );
}

/**
 * ChatGPT's recording waveform: thin rounded bars, newest on the right, the
 * history scrolling left. `level` changes only when the analyser reports, so a
 * fixed tick samples it: a quiet room still scrolls instead of freezing.
 */
function Waveform({ level }: { level: number }) {
  const [bars, setBars] = useState<number[]>(() => new Array<number>(WAVE_BARS).fill(0));
  const latest = useRef(level);
  latest.current = level;
  useEffect(() => {
    const timer = window.setInterval(() => setBars((previous) => [...previous.slice(1), latest.current]), WAVE_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span className="flex h-8 min-w-0 flex-1 items-center justify-end gap-[3px] overflow-hidden" aria-hidden>
      {bars.map((value, i) => (
        <span
          key={i}
          className="w-[3px] shrink-0 rounded-full bg-foreground"
          // sqrt lifts speech-level input (small raw values) into a visible range.
          style={{ height: `${Math.round(12 + 88 * Math.min(1, Math.sqrt(Math.max(0, value))))}%` }}
        />
      ))}
    </span>
  );
}

/** The tick finishes a draft. Nothing in this bar is a submit control. */
export function DictationBar({ dictation }: { dictation: UseDictationReturn }) {
  const { status, elapsedMs, remainingMs, level } = dictation;
  const recording = status === "recording";
  const nearLimit = remainingMs !== null && remainingMs > 0 && remainingMs <= 15_000;
  return (
    <div className="flex min-h-11 items-center gap-1" data-testid="dictation-bar">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        // While transcribing the X stops the upload; the recording is kept for Retry.
        aria-label={recording ? "Cancel recording" : "Cancel transcription"}
        data-testid="dictation-cancel"
        onClick={() => {
          haptic("selection");
          dictation.cancel();
        }}
        className="text-muted-foreground"
      >
        <XIcon aria-hidden />
      </Button>
      <div
        className="flex min-w-0 flex-1 items-center gap-2 text-ui tabular-nums text-foreground"
        role={recording ? "timer" : "status"}
        aria-live="off"
        data-testid="dictation-status"
      >
        {recording ? (
          <>
            {dictation.elsewhere ? (
              <span className="min-w-0 flex-1 truncate text-meta">Dictating for another chat</span>
            ) : <Waveform level={level} />}
            {remainingMs !== null ? (
              <DictationProgressRing progress={elapsedMs / (elapsedMs + remainingMs)} nearLimit={nearLimit} />
            ) : null}
            <span className="shrink-0"><span className="sr-only">Recording </span>{formatElapsed(elapsedMs)}</span>
            {nearLimit ? (
              <span className="shrink-0 text-meta text-warning max-[360px]:sr-only">{Math.ceil(remainingMs / 1000)}s left</span>
            ) : null}
          </>
        ) : (
          <>
            <Spinner size={16} label={null} className="text-muted-foreground" />
            <span className="truncate text-muted-foreground">
              {status === "requesting" ? "Starting microphone…" : "Transcribing…"}
            </span>
          </>
        )}
      </div>
      {recording ? (
        <Button
          type="button"
          variant="primary"
          size="md"
          aria-label="Finish dictation and insert into draft"
          data-testid="dictation-insert"
          onClick={() => {
            haptic("light");
            dictation.stop();
          }}
        >
          <CheckIcon aria-hidden />
          Done
        </Button>
      ) : null}
    </div>
  );
}
