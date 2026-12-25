import { useState } from "react";
import { CircleHelpIcon, DownloadIcon, MicIcon, RotateCwIcon, SettingsIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isNativeShell } from "@/platform/native-shell";
import { getOmpLocal } from "@/platform/local-mode";
import { CopyButton } from "../parts/CopyButton";
import { ErrorNotice } from "../ui/ErrorNotice";
import { errorRecoveryAction } from "../ui/error-recovery";
import { daemonErrorCause } from "../ui/OwnedBySession";
import { BottomSheet } from "../ui/Sheet";
import type { UseDictationReturn } from "./use-dictation";

/** Recovery never sends a prompt or discards the recording kept for transcription. */
export function DictationNotice({ dictation, message, onDismiss, onRetry, className }: {
  dictation: UseDictationReturn;
  message: string;
  onDismiss: () => void;
  onRetry?: () => void;
  className?: string;
}) {
  const [help, setHelp] = useState<"microphone" | "speech" | null>(null);
  const raw = dictation.recoveryError;
  const text = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : message;
  const needsSpeechSetup = /asr|parakeet|sherpa|speech.*(?:model|install)|transcrib.*(?:not installed|not configured|unavailable)|model.*(?:not installed|missing)/i.test(text);
  const retry = onRetry ?? (() => dictation.retry());
  const bridge = getOmpLocal();
  const action = dictation.status === "denied"
    ? bridge
      ? { label: "Microphone settings", icon: SettingsIcon, onClick: () => bridge.openAppSettings() }
      : { label: "Microphone help", icon: CircleHelpIcon, onClick: () => setHelp("microphone") }
    : needsSpeechSetup ? { label: "Set up dictation", icon: DownloadIcon, onClick: () => setHelp("speech") }
      : dictation.canRetry && daemonErrorCause(raw ?? message) === "connection" ? { label: "Retry", icon: RotateCwIcon, onClick: retry }
      : errorRecoveryAction(raw ?? message) ?? (dictation.canRetry
        ? { label: "Retry", icon: RotateCwIcon, onClick: retry }
        : { label: "Record again", icon: MicIcon, onClick: () => void dictation.start() });
  return <>
    <ErrorNotice message={dictation.status === "denied" ? "The microphone is blocked" : message} action={action} onDismiss={onDismiss} className={className} testId="dictation-error" />
    <BottomSheet open={help !== null} onOpenChange={(open) => { if (!open) setHelp(null); }} title={help === "microphone" ? "Microphone access" : "Set up dictation"}>
      <div className="space-y-4 pb-2 text-ui">
        {help === "microphone" ? <>
          <p>{isNativeShell() ? "Android Settings → Apps → omp-pulse → Permissions → Microphone." : "Allow the microphone for this site in your browser."}</p>
          <Button type="button" variant="primary" size="lg" className="w-full" onClick={() => { setHelp(null); void dictation.start(); }}>
            <MicIcon aria-hidden strokeWidth={1.75} />
            Try again
          </Button>
        </> : <>
          <p>Run this in a terminal on your computer. It downloads about 650 MB.</p>
          <div className="flex min-h-[52px] min-w-0 items-center gap-3 rounded-xl bg-card py-1.5 pl-4 pr-1.5">
            <code className="min-w-0 flex-1 select-text break-words font-mono text-code [overflow-wrap:anywhere]">omp-pulse asr install</code>
            <CopyButton text="omp-pulse asr install" label="Copy setup command" />
          </div>
          {dictation.canRetry ? <Button type="button" variant="primary" size="lg" className="w-full" onClick={() => { setHelp(null); retry(); }}>
            <RotateCwIcon aria-hidden strokeWidth={1.75} />
            Retry with my recording
          </Button> : null}
        </>}
      </div>
    </BottomSheet>
  </>;
}
