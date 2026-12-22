/**
 * The one voice call this device can hold. omp runs it, in the conversation it
 * was started from; this side owns the microphone, the speaker and the WebRTC
 * peer. It lives outside the screens, so opening another chat never drops it.
 * The daemon hangs up once renewals stop (src/omp/child/call.rs).
 */
import { isNativeShell } from "../platform/native-shell";

export type CallActivity = "listening" | "working" | "speaking";

export interface CallSnapshot {
  status: "idle" | "connecting" | "live";
  sessionPath: string | null;
  activity: CallActivity;
  muted: boolean;
  /** The words being said, by whoever spoke last. */
  caption: { role: "user" | "assistant"; text: string } | null;
  /** Epoch ms the call connected. */
  startedAt: number | null;
}

export type CallStatusReply =
  | { active: true; phase: string }
  | { active: false; reason: string; error?: string };

export interface CallApi {
  startCall(sessionPath: string, sdpOffer: string): Promise<{ callId: string; sdpAnswer: string }>;
  renewCall(sessionPath: string, callId: string): Promise<CallStatusReply>;
  endCall(sessionPath: string, callId: string): Promise<void>;
}

const IDLE: CallSnapshot = {
  status: "idle", sessionPath: null, activity: "listening", muted: false, caption: null, startedAt: null,
};

const RENEW_MS = 10_000;
/** Matches the daemon's lease: past this it has hung up, whatever this side believes. */
const LEASE_MS = 45_000;
const CONNECT_MS = 20_000;
const ICE_GATHER_MS = 2_000;
const LEVEL_MS = 100;
/** Remote audio louder than this is omp speaking; the gap between words must not flicker. */
const SPEAKING_LEVEL = 0.015;
const SPEAKING_HOLD_MS = 700;

const LEFT_APP = "The call ended because you left Pulse.";

export function callSupported(): boolean {
  return typeof window !== "undefined" && window.isSecureContext !== false
    && typeof RTCPeerConnection === "function"
    && typeof navigator.mediaDevices?.getUserMedia === "function";
}

/** What to say about a call the daemon reports as over; null when the user ended it. */
export function endNotice(reason: string, error?: string): string | null {
  switch (reason) {
    case "ended": return null;
    case "idle": return "The call ended after 3 quiet minutes.";
    case "replaced": return "The call moved to another device.";
    case "failed": return error ? `The call ended. ${error}` : "The call ended unexpectedly.";
    default: return "The call was cut off.";
  }
}

function microphoneError(error: unknown): Error {
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new Error(isNativeShell()
      ? "Allow Microphone in Android app permissions to make a call."
      : "Allow this site to use the microphone to make a call.");
  }
  if (name === "NotFoundError") return new Error("No microphone was found.");
  return new Error("Couldn’t open the microphone.");
}

function meter(context: AudioContext, stream: MediaStream): () => number {
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return () => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / samples.length);
  };
}

const silent = () => 0;

/** One attempt's browser resources, released together. */
class Line {
  readonly peer = new RTCPeerConnection();
  readonly speaker = new Audio();
  callId: string | null = null;
  microphone: MediaStream | null = null;
  context: AudioContext | null = null;
  input: () => number = silent;
  output: () => number = silent;
  timers: number[] = [];
  screen: { release(): Promise<void> } | null = null;
  closed = false;

  constructor(readonly api: CallApi, readonly sessionPath: string) {}

  close(): void {
    this.closed = true;
    for (const timer of this.timers) window.clearInterval(timer);
    this.peer.onconnectionstatechange = null;
    this.peer.close();
    this.releaseMicrophone();
    this.speaker.srcObject = null;
    void this.context?.close().catch(() => undefined);
    void this.screen?.release().catch(() => undefined);
  }

  releaseMicrophone(): void {
    for (const track of this.microphone?.getTracks() ?? []) track.stop();
  }
}

export class VoiceCall {
  private snapshot = IDLE;
  private readonly listeners = new Set<() => void>();
  private line: Line | null = null;
  private phase = "connecting";
  private spokeAt = -Infinity;
  /** Current loudness, read by the orb each frame without redrawing React. */
  readonly level = { input: 0, output: 0 };
  /** Told why a call ended when the user did not end it. */
  onNotice: (message: string) => void = () => undefined;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): CallSnapshot => this.snapshot;

  private set(patch: Partial<CallSnapshot>): void {
    if (Object.entries(patch).every(([key, value]) => this.snapshot[key as keyof CallSnapshot] === value)) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Call from a tap: the microphone prompt and audio playback need one. */
  async start(api: CallApi, sessionPath: string): Promise<void> {
    this.end();
    const line = new Line(api, sessionPath);
    this.line = line;
    this.phase = "connecting";
    this.spokeAt = -Infinity;
    this.set({ ...IDLE, status: "connecting", sessionPath });
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("pagehide", this.leave);
    try {
      await this.connect(line);
    } catch (error) {
      // A call ended while it was connecting has nothing to report.
      if (line.closed) return;
      this.finish(line, error instanceof Error ? error.message : "The call couldn’t connect.");
    }
  }

  private async connect(line: Line): Promise<void> {
    line.speaker.autoplay = true;
    const context = new AudioContext();
    line.context = context;
    void context.resume().catch(() => undefined);
    try {
      line.microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      throw microphoneError(error);
    }
    // Granted only after the call was cancelled: never leave the microphone on.
    if (line.closed) { line.releaseMicrophone(); return; }
    line.input = meter(context, line.microphone);
    this.applyMute(line);
    for (const track of line.microphone.getAudioTracks()) line.peer.addTrack(track, line.microphone);
    line.peer.createDataChannel("oai-events");
    line.peer.ontrack = ({ streams: [stream] }) => {
      if (!stream || line.closed) return;
      line.speaker.srcObject = stream;
      void line.speaker.play().catch(() => undefined);
      line.output = meter(context, stream);
    };

    await line.peer.setLocalDescription(await line.peer.createOffer());
    await gathered(line.peer);
    if (line.closed) return;
    const { callId, sdpAnswer } = await line.api.startCall(line.sessionPath, line.peer.localDescription!.sdp);
    line.callId = callId;
    if (line.closed) { hangUp(line); return; }
    const connected = this.connected(line);
    await line.peer.setRemoteDescription({ type: "answer", sdp: sdpAnswer });
    await connected;
    if (line.closed) return;
    this.set({ status: "live", startedAt: Date.now() });
    this.watch(line);
    void this.keepScreenOn(line);
  }

  private connected(line: Line): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("The call couldn’t connect. Check your network and try again.")), CONNECT_MS);
      line.timers.push(timer);
      line.peer.onconnectionstatechange = () => {
        const state = line.peer.connectionState;
        if (state === "connected") { window.clearTimeout(timer); resolve(); return; }
        if (state !== "failed") return;
        window.clearTimeout(timer);
        // Rejecting is a no-op once connected; a live call then ends here.
        reject(new Error("The call couldn’t connect. Check your network and try again."));
        if (this.snapshot.status === "live") this.finish(line, "The call lost its connection.");
      };
    });
  }

  private watch(line: Line): void {
    let renewedAt = Date.now();
    line.timers.push(window.setInterval(() => {
      void line.api.renewCall(line.sessionPath, line.callId!).then((status) => {
        if (line.closed) return;
        if (!status.active) { this.finish(line, endNotice(status.reason, status.error)); return; }
        renewedAt = Date.now();
        this.phase = status.phase;
      }, () => {
        // One lost renewal is a blip; a whole lease means the daemon hung up.
        if (!line.closed && Date.now() - renewedAt > LEASE_MS) this.finish(line, "The call lost its connection to your computer.");
      });
    }, RENEW_MS));
    line.timers.push(window.setInterval(() => {
      this.level.input = this.snapshot.muted ? 0 : line.input();
      this.level.output = line.output();
      this.updateActivity();
    }, LEVEL_MS));
  }

  private updateActivity(): void {
    const now = Date.now();
    if (this.level.output > SPEAKING_LEVEL) this.spokeAt = now;
    this.set({
      activity: now - this.spokeAt < SPEAKING_HOLD_MS ? "speaking" : this.phase === "working" ? "working" : "listening",
    });
  }

  /** `live_*` frames, which reach the phone only while the call's own chat is open. */
  receive(sessionPath: string, frame: Record<string, unknown>): void {
    const line = this.line;
    if (!line || sessionPath !== line.sessionPath) return;
    if (frame.type === "live_phase" && typeof frame.phase === "string") {
      this.phase = frame.phase;
      this.updateActivity();
    } else if (frame.type === "live_transcript" && typeof frame.text === "string") {
      this.set({ caption: { role: frame.role === "user" ? "user" : "assistant", text: frame.text } });
    } else if (frame.type === "live_end" && this.snapshot.status === "live") {
      // Ask which end this was: the frame of a replaced call looks the same.
      void line.api.renewCall(line.sessionPath, line.callId!).then((status) => {
        if (!line.closed && !status.active) this.finish(line, endNotice(status.reason, status.error));
      }, () => undefined);
    }
  }

  toggleMute = (): void => {
    if (!this.line) return;
    this.set({ muted: !this.snapshot.muted });
    this.applyMute(this.line);
  };

  private applyMute(line: Line): void {
    for (const track of line.microphone?.getAudioTracks() ?? []) track.enabled = !this.snapshot.muted;
  }

  end = (): void => {
    if (this.line) this.finish(this.line, null);
  };

  private finish(line: Line, notice: string | null): void {
    if (line.closed) return;
    line.close();
    hangUp(line);
    if (this.line !== line) return;
    this.line = null;
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("pagehide", this.leave);
    this.level.input = this.level.output = 0;
    this.set(IDLE);
    if (notice) this.onNotice(notice);
  }

  private leave = (): void => {
    if (this.line) this.finish(this.line, LEFT_APP);
  };

  private onVisibility = (): void => {
    if (document.visibilityState === "visible") {
      // The system drops a screen lock whenever the page is hidden.
      if (this.line && this.snapshot.status === "live") void this.keepScreenOn(this.line);
      return;
    }
    // The Android shell freezes a hidden page, microphone included. A browser
    // tab keeps talking in the background.
    if (isNativeShell()) this.leave();
  };

  private async keepScreenOn(line: Line): Promise<void> {
    try {
      const lock = await navigator.wakeLock?.request("screen");
      if (!lock) return;
      // Taken again on every return to the page: keep one.
      const spare = line.closed ? lock : line.screen;
      if (!line.closed) line.screen = lock;
      void spare?.release().catch(() => undefined);
    } catch {
      // Refused in low-power mode, or absent in this WebView: the call still works.
    }
  }
}

function hangUp(line: Line): void {
  if (!line.callId) return;
  void line.api.endCall(line.sessionPath, line.callId).catch(() => undefined);
}

/** omp takes one complete offer, so wait briefly for the network candidates. */
function gathered(peer: RTCPeerConnection): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => { if (peer.iceGatheringState === "complete") done(); };
    const timer = window.setTimeout(done, ICE_GATHER_MS);
    peer.addEventListener("icegatheringstatechange", check);
  });
}

export const voiceCall = new VoiceCall();
