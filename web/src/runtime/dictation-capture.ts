import { dictatedText, type TranscriptQuality } from "../domain/voice-intent";
import { makeCommandId } from "./offline-queue";

interface NativeSpeechPlugin {
  isAvailable(): Promise<{ available: boolean; onDevice?: boolean }>;
  start(options: { takeId: string; language?: string }): Promise<{ started: boolean }>;
  stop(options: { takeId: string }): Promise<void>;
  cancel(options: { takeId: string }): Promise<void>;
  addListener(event: string, cb: (data: Record<string, unknown>) => void): Promise<{ remove: () => Promise<void> }>;
}

function getNativeSpeech(): NativeSpeechPlugin | null {
  if (typeof window === "undefined") return null;
  const cap = (window as unknown as {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      Plugins?: Record<string, unknown>;
      registerPlugin?: (name: string) => unknown;
    };
  }).Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  const plugin = cap.Plugins?.OmpSpeech ?? cap.registerPlugin?.("OmpSpeech");
  if (!plugin || typeof (plugin as NativeSpeechPlugin).start !== "function") return null;
  return plugin as NativeSpeechPlugin;
}

export function canRecord(): boolean {
  if (typeof window === "undefined") return false;
  if (getNativeSpeech() !== null) return true;
  // MediaRecorder and getUserMedia require HTTPS (secure context).
  // The app is served over a Tailscale HTTPS name, so this normally holds —
  // but when it does not we report unsupported with a reason rather than
  // failing at tap time.
  if ((window as unknown as { isSecureContext?: boolean }).isSecureContext === false) return false;
  return (
    typeof window !== "undefined" &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function" &&
    typeof MediaRecorder !== "undefined"
  );
}

export function unsupportedReason(): string {
  if (typeof window !== "undefined" && (window as unknown as { isSecureContext?: boolean }).isSecureContext === false) {
    return "Voice input needs an HTTPS address; this page is not a secure context.";
  }
  if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return "Voice input not supported in this browser.";
  }
  return "Voice input unavailable.";
}

function releaseTracks(stream: MediaStream | null): void {
  if (!stream || typeof stream.getTracks !== "function") return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

// Peak RMS below this is considered silence (mic captured no sound).
const SILENT_THRESHOLD = 0.02;

// The decoder cuts a file at five minutes. Rotate independent, playable
// files on the same stream; none leaves the browser before Done.
const CLIP_MS = 240_000;
const BROWSER_LIMIT_MS = 15 * 60_000;

interface Destination {
  scope: string | null;
  current: () => boolean;
  finishing: () => void;
  warm: () => void;
  audio: (clips: readonly Blob[], elapsedMs: number) => void;
  words: (text: string, quality: TranscriptQuality) => void;
  failed: (message: string, code: string, cause?: unknown) => void;
}

interface Snapshot {
  status: "idle" | "requesting" | "recording" | "transcribing";
  scope: string | null;
  interimText: string;
  elapsedMs: number;
  remainingMs: number | null;
  level: number;
}
const idle: Snapshot = { status: "idle", scope: null, interimText: "", elapsedMs: 0, remainingMs: null, level: 0 };

/** One foreground microphone per paired app. A screen can observe a recording
 * or finish it, but only the draft that started it can receive the words. */
export class DictationCapture {
  private snapshot = idle;
  private readonly listeners = new Set<() => void>();
  private destination: Destination | null = null;
  private clock?: number;
  private began = 0;
  private speech: NativeSpeechPlugin | null = null;
  private takeId: string | null = null;
  private handles: Array<{ remove: () => Promise<void> }> = [];
  private restart?: number;
  private deadline?: number;
  private confirmed = "";
  private hypothesis = "";
  private incomplete = false;
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private clips: Blob[] = [];
  private rotate?: number;
  private audioContext: AudioContext | null = null;
  private frame?: number;
  private measured = false;
  private peak = 0;

  getSnapshot = () => this.snapshot;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  private publish(patch: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const notify of this.listeners) notify();
  }

  private hide = () => { if (document.hidden) this.stop(); };

  async start(destination: Destination) {
    if (this.destination) return;
    this.destination = destination;
    this.publish({ status: "requesting", scope: destination.scope });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.hide);
      window.addEventListener("pagehide", this.stop);
    }
    const speech = getNativeSpeech();
    if (speech) {
      try {
        const { available } = await speech.isAvailable();
        if (this.destination !== destination) return;
        if (available) {
          this.speech = speech;
          await this.listen(speech, destination);
          return;
        }
      } catch (cause) {
        if (this.destination !== destination) return;
        if (cause && typeof cause === "object" && "code" in cause && cause.code === "denied") {
          this.fail("Microphone access is blocked.", "denied", cause);
          return;
        }
        // Only an unavailable recogniser at startup may use the browser.
        // Never switch services halfway through a recording.
        this.detachSpeech();
      }
    }
    destination.warm();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      if (this.destination !== destination) { releaseTracks(stream); return; }
      this.stream = stream;
      if (!destination.current()) { this.cancel(); return; }
      this.recordClip(stream);
      await this.meter(stream);
      if (this.stream === stream && this.snapshot.status === "requesting") this.recording();
    } catch (cause) {
      if (this.destination !== destination) return;
      const name = cause && typeof cause === "object" && "name" in cause ? cause.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
        this.fail("Microphone access is blocked.", "denied", cause);
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        this.fail("No microphone found. Connect a microphone and try again.", "audio", cause);
      } else this.fail("Could not start recording. Try again.", "audio", cause);
    }
  }

  private recording() {
    this.began = Date.now();
    this.publish({ status: "recording", remainingMs: this.speech ? null : BROWSER_LIMIT_MS });
    this.clock = window.setInterval(() => {
      if (!this.destination?.current()) { this.cancel(); return; }
      const elapsedMs = Math.max(0, Date.now() - this.began);
      this.publish({ elapsedMs, remainingMs: this.speech ? null : Math.max(0, BROWSER_LIMIT_MS - elapsedMs) });
      if (!this.speech && elapsedMs >= BROWSER_LIMIT_MS) this.stop();
    }, 1000);
  }

  private async listen(speech: NativeSpeechPlugin, destination: Destination) {
    const attach = async (name: string, receive: (data: Record<string, unknown>) => void) => {
      const handle = await speech.addListener(name, data => {
        if (this.destination === destination && this.takeId && data.takeId === this.takeId) receive(data);
      });
      if (this.destination === destination && this.speech === speech) this.handles.push(handle);
      else void handle.remove().catch(() => undefined);
    };
    await Promise.all([
      attach("speechRms", data => {
        if (typeof data.level === "number" && data.level !== this.snapshot.level) this.publish({ level: data.level });
      }),
      attach("speechPartial", data => {
        if (typeof data.text !== "string") return;
        const words = data.text.trim();
        if (!words || words === this.hypothesis) return;
        this.hypothesis = words;
        this.publish({ interimText: dictatedText(this.confirmed, words) });
      }),
      attach("speechFinal", data => this.phrase(typeof data.text === "string" ? data.text.trim() : "", data.complete === true)),
      attach("speechError", data => this.phrase(typeof data.partial === "string" ? data.partial.trim() : "", false, {
        code: typeof data.code === "string" ? data.code : "error",
        message: typeof data.message === "string" ? data.message : "Could not transcribe speech. Try again.",
      })),
    ]);
    if (this.destination === destination) await this.beginPhrase(speech);
  }

  private async beginPhrase(speech: NativeSpeechPlugin) {
    if (!this.destination?.current()) { this.cancel(); return; }
    const takeId = makeCommandId();
    this.takeId = takeId;
    try {
      await speech.start({ takeId, language: navigator.language || undefined });
    } catch (cause) {
      if (this.takeId !== takeId) return;
      if (this.snapshot.status === "requesting") throw cause;
      this.phrase("", false, { code: "error", message: "Could not restart the microphone. Try again." });
      return;
    }
    if (this.takeId !== takeId) {
      void speech.cancel({ takeId }).catch(() => undefined);
    } else if (this.snapshot.status === "requesting") this.recording();
  }

  private phrase(words: string, complete: boolean, failure?: { code: string; message: string }) {
    const speech = this.speech;
    if (!speech) return;
    // Android ends an utterance on silence, sometimes with NO_MATCH. Retire
    // its ID before the next start so a second terminal event cannot duplicate it.
    this.takeId = null;
    const text = words || this.hypothesis;
    this.hypothesis = "";
    if (text) {
      this.confirmed = dictatedText(this.confirmed, text);
      if (!complete || !words) this.incomplete = true;
    }
    const fatal = failure && failure.code !== "no_match";
    if (this.snapshot.status === "transcribing" || fatal) {
      this.finishSpeech(fatal ? failure : undefined);
      return;
    }
    if (this.snapshot.status === "requesting") this.recording();
    this.publish({ interimText: this.confirmed, level: 0 });
    // Let the speech service release the previous recogniser. A provider
    // that returns no speech immediately must not spin on an empty room.
    this.restart = window.setTimeout(() => {
      if (this.speech === speech && this.snapshot.status === "recording") void this.beginPhrase(speech);
    }, text ? 80 : 400);
  }

  private finishSpeech(failure?: { code: string; message: string }) {
    const text = dictatedText(this.confirmed, this.hypothesis);
    if (!text) {
      this.fail(failure?.message ?? "Did not catch that. Try again.", failure?.code ?? "no_match");
      return;
    }
    const quality = failure || this.incomplete || this.hypothesis ? "partial" : "final";
    const destination = this.destination;
    if (this.snapshot.status !== "transcribing") destination?.finishing();
    this.cancel();
    if (destination?.current()) destination.words(text, quality);
  }

  private recordClip(stream: MediaStream) {
    const recorder = new MediaRecorder(stream, { audioBitsPerSecond: 48_000 });
    this.recorder = recorder;
    const parts: Blob[] = [];
    recorder.ondataavailable = event => {
      if (this.recorder === recorder && event.data.size) parts.push(event.data);
    };
    recorder.onerror = () => {
      if (this.recorder === recorder) this.fail("Recording failed. Try again.", "audio");
    };
    recorder.onstop = () => {
      if (this.recorder !== recorder) return;
      this.recorder = null;
      window.clearTimeout(this.rotate);
      if (parts.length) this.clips.push(new Blob(parts, { type: recorder.mimeType || parts[0].type || "audio/webm" }));
      if (this.snapshot.status === "recording" && stream.active !== false && this.rolling) {
        this.rolling = false;
        try { this.recordClip(stream); return; }
        catch { /* Keep the previous clips if the device became unavailable. */ }
      }
      this.finishAudio();
    };
    recorder.start();
    this.rotate = window.setTimeout(() => {
      if (this.recorder !== recorder || this.snapshot.status !== "recording") return;
      this.rolling = true;
      try { recorder.stop(); } catch { this.finishAudio(); }
    }, CLIP_MS);
  }
  private rolling = false;

  private finishAudio() {
    if (this.measured && this.peak < SILENT_THRESHOLD) {
      this.fail("No sound detected. Check that your microphone is not muted and no other app is using it, then try again.", "silent");
      return;
    }
    const clips = this.clips;
    if (!clips.length) { this.fail("No audio captured. Try again.", "audio"); return; }
    const destination = this.destination;
    const elapsed = Math.max(0, Date.now() - this.began);
    if (this.snapshot.status !== "transcribing") destination?.finishing();
    this.cancel();
    if (destination?.current()) destination.audio(clips, elapsed);
  }

  private async meter(stream: MediaStream) {
    const AC = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    try {
      const ctx = new AC();
      this.audioContext = ctx;
      if (ctx.state === "suspended") await ctx.resume();
      if (ctx !== this.audioContext) return;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      let shownAt = 0;
      const tick = (now: number) => {
        if (ctx !== this.audioContext) return;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const sample of data) sum += ((sample - 128) / 128) ** 2;
        const rms = Math.sqrt(sum / data.length);
        this.measured = true;
        this.peak = Math.max(this.peak, rms);
        const level = Math.round(Math.min(1, rms * 4) * 20) / 20;
        if (level !== this.snapshot.level && now - shownAt >= 66) {
          this.publish({ level });
          shownAt = now;
        }
        this.frame = window.requestAnimationFrame(tick);
      };
      this.frame = window.requestAnimationFrame(tick);
    } catch { /* Metering is optional. Keep the original MediaStream. */ }
  }

  stop = () => {
    if (this.snapshot.status === "requesting") { this.cancel(); return; }
    if (this.snapshot.status !== "recording") return;
    this.destination?.finishing();
    this.publish({ status: "transcribing" });
    window.clearInterval(this.clock);
    window.clearTimeout(this.restart);
    window.clearTimeout(this.rotate);
    if (this.speech) {
      const takeId = this.takeId;
      if (!takeId) { this.finishSpeech(); return; }
      // stopListening is not guaranteed to produce a terminal callback.
      this.deadline = window.setTimeout(() => {
        if (this.takeId === takeId) this.finishSpeech();
      }, 1500);
      void this.speech.stop({ takeId }).catch(() => undefined);
    } else if (this.recorder) {
      const recorder = this.recorder;
      this.deadline = window.setTimeout(() => {
        if (this.recorder === recorder) this.finishAudio();
      }, 1500);
      if (recorder.state !== "inactive") {
        try { recorder.stop(); } catch { this.finishAudio(); }
      }
    }
  };

  private fail(message: string, code: string, cause?: unknown) {
    const destination = this.destination;
    this.cancel();
    if (destination?.current()) destination.failed(message, code, cause);
  }

  private detachSpeech() {
    const takeId = this.takeId;
    this.takeId = null;
    if (takeId) void this.speech?.cancel({ takeId }).catch(() => undefined);
    this.speech = null;
    for (const handle of this.handles) void handle.remove().catch(() => undefined);
    this.handles = [];
    this.confirmed = this.hypothesis = "";
    this.incomplete = false;
  }

  cancel = () => {
    if (!this.destination) return;
    this.destination = null;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.hide);
      window.removeEventListener("pagehide", this.stop);
    }
    window.clearInterval(this.clock);
    window.clearTimeout(this.restart);
    window.clearTimeout(this.rotate);
    window.clearTimeout(this.deadline);
    this.clock = this.restart = this.rotate = this.deadline = undefined;
    this.detachSpeech();
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder && recorder.state !== "inactive") {
      try { recorder.stop(); } catch { /* Device already closed. */ }
    }
    this.clips = [];
    this.rolling = false;
    if (this.frame !== undefined) window.cancelAnimationFrame(this.frame);
    this.frame = undefined;
    void this.audioContext?.close().catch(() => undefined);
    this.audioContext = null;
    this.measured = false;
    this.peak = 0;
    releaseTracks(this.stream);
    this.stream = null;
    this.publish(idle);
  };
}
