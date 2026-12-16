"use client";

import { useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { TranscriptQuality } from "../../domain/voice-intent";
import { canRecord, DictationCapture, unsupportedReason } from "../../runtime/dictation-capture";
import { keepBackgroundRecording, receiveBackgroundRecording, type Recording as Take } from "../../runtime/dictation-retry";
import { currentDraftGeneration, getDraftNamespace } from "./use-draft";
import { Microphone } from "./DictationScope";
import { DaemonApi } from "../../runtime/rpc-client";
import { readPairingToken } from "../../platform/browser-storage";
import { humanizeDaemonError } from "../ui/OwnedBySession";

/** How long POST /api/transcribe may take: a fixed allowance plus the audio itself. */
export function transcribeDeadlineMs(audioMs: number): number {
  return 30_000 + Math.max(0, Math.round(audioMs));
}

function ownsRecording(take: Pick<Take, "generation" | "namespace">): boolean {
  return take.generation === currentDraftGeneration() && take.namespace === getDraftNamespace();
}

class TranscribeDeadlineError extends Error {}

// ─── Public types ───────────────────────────────────────────────────────

export type DictationStatus =
  | "unsupported"
  | "idle"
  | "requesting"
  | "recording"
  | "transcribing"
  | "denied"
  | "error";

export interface UseDictationOptions {
  /** When omitted the hook creates one from the stored pairing token. */
  daemonApi?: DaemonApi;
  /**
   * Where the transcript belongs (the composer's session). Captured when a
   * recording starts and handed back with its transcript; a kept recording is
   * dropped once the scope changes.
   */
  scope?: string | null;
  /** The draft at Done, before a delayed transcript can race an edit. */
  readPrefix?: () => string;
  onTranscribed: (text: string, scope: string | null, quality: TranscriptQuality, prefix?: string) => void;
  onError?: (message: string) => void;
}

export interface UseDictationReturn {
  status: DictationStatus;
  /** Human reason when status === "unsupported". */
  reason: string | null;
  /** Human error when status === "denied" or "error". */
  error: string | null;
  /** Last error, persists for UI toast even after status transitions. Alias of error for now but surfaced as lastError per spec. */
  lastError: string | null;
  /** Original failure, retained for recovery routing before humanization. */
  recoveryError?: unknown;
  /** Milliseconds since recording started. */
  elapsedMs: number;
  /** Android has no countdown. Browser recordings have a memory bound. */
  remainingMs: number | null;
  elsewhere?: boolean;
  /** True when the mic can actually be used right now. */
  canRecord: boolean;
  /** Live input level 0..1 while recording (driven by AnalyserNode or native SpeechRecognizer). */
  level: number;
  /** Live partial transcript while native speech recognition is listening. */
  interimText?: string;
  /** True when the last completed recording never exceeded the noise floor. */
  silent: boolean;
  /** A failed or cancelled transcription kept its recording for this scope. */
  canRetry: boolean;
  start: () => Promise<void>;
  stop: () => void;
  cancel: () => void;
  toggle: () => void;
  /** Transcribe the kept recording again, without speaking again. */
  retry: () => void;
  /** Forget the kept recording. */
  discardRetry: () => void;
}

export function useDictation(options: UseDictationOptions): UseDictationReturn {
  const { scope = null } = options;
  const shared = useContext(Microphone);
  const [capture] = useState(() => shared ?? new DictationCapture());
  const live = useSyncExternalStore(capture.subscribe, capture.getSnapshot, capture.getSnapshot);
  const scopeRef = useRef(scope);
  const mounted = useRef(true);
  const keptRef = useRef<Take | null>(null);
  const upload = useRef<{ take: Take; controller: AbortController } | null>(null);
  const [status, setStatus] = useState<DictationStatus>(() => canRecord() ? "idle" : "unsupported");
  const [error, setError] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<unknown>(null);
  const [silent, setSilent] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [api] = useState(() => options.daemonApi ?? new DaemonApi(readPairingToken() ?? "", window.location.origin));
  const daemon = options.daemonApi ?? api;

  useLayoutEffect(() => {
    scopeRef.current = scope;
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Standalone editors own their own microphone. In the app it lives
      // above navigation, so even closing this editor keeps listening.
      if (!shared) capture.stop();
    };
  }, [scope, capture, shared]);

  const discardRetry = useCallback(() => {
    keptRef.current = null;
    setCanRetry(false);
  }, []);

  useLayoutEffect(() => {
    if (keptRef.current && keptRef.current.scope !== scope) {
      discardRetry();
      setStatus("idle");
      setError(null);
    }
    if (!scope) return;
    return receiveBackgroundRecording(getDraftNamespace(), scope, ({ take, message }) => {
      if (!ownsRecording(take) || upload.current || keptRef.current || capture.getSnapshot().status !== "idle") return;
      keptRef.current = take;
      setStatus("error");
      setError(message);
      setCanRetry(true);
    });
  }, [scope, capture, discardRetry]);

  const fail = (message: string, code: string, cause?: unknown) => {
    setSilent(code === "silent");
    setRecoveryError(cause);
    setError(message);
    setStatus(code === "denied" ? "denied" : "error");
    options.onError?.(message);
  };

  const transcribe = async (take: Take) => {
    if (!ownsRecording(take)) return;
    discardRetry();
    setStatus("transcribing");
    setError(null);
    setRecoveryError(null);
    const controller = new AbortController();
    const { signal } = controller;
    upload.current = { take, controller };
    // Race the deadline even if the transport ignores the abort signal.
    const aborted = Promise.withResolvers<never>();
    signal.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
    const timer = window.setTimeout(() => controller.abort(new TranscribeDeadlineError("deadline")), transcribeDeadlineMs(take.audioMs));
    const words: string[] = [];
    try {
      for (const clip of take.clips) {
        const result = await Promise.race([daemon.transcribe(clip, signal), aborted.promise]);
        if (signal.aborted || !ownsRecording(take)) return;
        if (result.trim()) words.push(result.trim());
      }
    } catch (err) {
      if (upload.current?.controller !== controller || !ownsRecording(take)) return;
      const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
      const message = err instanceof TranscribeDeadlineError
        ? "Couldn't transcribe in time."
        : /network|fetch/i.test(raw) ? "Couldn't reach your computer to transcribe." : humanizeDaemonError(err);
      if (!mounted.current || scopeRef.current !== take.scope) {
        upload.current = null;
        setStatus("idle");
        keepBackgroundRecording(take, message);
      } else {
        keptRef.current = take;
        setCanRetry(true);
        fail(message, "upload", err);
      }
      return;
    } finally {
      window.clearTimeout(timer);
      if (upload.current?.controller === controller) {
        upload.current = null;
        if (!ownsRecording(take)) setStatus("idle");
      }
    }
    if (words.length === 0) { fail("Did not catch that. Try again.", "no_match"); return; }
    setStatus("idle");
    options.onTranscribed(words.join(" "), take.scope, "final", take.prefix);
  };

  const start = async () => {
    if (upload.current || capture.getSnapshot().status !== "idle") return;
    if (!canRecord()) { setStatus("unsupported"); return; }
    discardRetry();
    setStatus("idle");
    setError(null);
    setRecoveryError(null);
    setSilent(false);
    const owner = { scope, namespace: getDraftNamespace(), generation: currentDraftGeneration() };
    let prefix: string | undefined;
    await capture.start({
      scope,
      current: () => ownsRecording(owner),
      finishing: () => { prefix = options.readPrefix?.(); },
      warm: () => { void daemon.warmTranscriber?.(); },
      audio: (clips, audioMs) => { void transcribe({ ...owner, clips, audioMs, prefix }); },
      words: (text, quality) => options.onTranscribed(text, scope, quality, prefix),
      failed: fail,
    });
  };

  const cancel = useCallback(() => {
    if (capture.getSnapshot().status !== "idle") { capture.cancel(); return; }
    if (upload.current) {
      const { take, controller } = upload.current;
      upload.current = null;
      controller.abort();
      if (ownsRecording(take)) {
        keptRef.current = take;
        setCanRetry(true);
      }
    }
    setStatus("idle");
    setError(null);
    setSilent(false);
  }, [capture]);

  const retry = () => {
    const kept = keptRef.current;
    if (!kept || upload.current || capture.getSnapshot().status !== "idle") return;
    if (kept.scope !== scope || !ownsRecording(kept)) { discardRetry(); return; }
    void transcribe(kept);
  };
  const active = live.status !== "idle";
  const elsewhere = active && live.scope !== scope;
  return {
    status: active ? live.status : status,
    reason: status === "unsupported" ? unsupportedReason() : null,
    error, lastError: error, recoveryError,
    elapsedMs: live.elapsedMs, remainingMs: live.remainingMs, level: live.level,
    interimText: elsewhere ? "" : live.interimText,
    elsewhere, silent, canRecord: status !== "unsupported", canRetry: canRetry && !active,
    start, stop: capture.stop, cancel, retry, discardRetry,
    toggle: () => {
      if (capture.getSnapshot().status === "recording") capture.stop();
      else void start();
    },
  };
}
