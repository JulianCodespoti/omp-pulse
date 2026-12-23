/**
 * The one voice call this device can hold. omp runs it, in the conversation it
 * was started from; this side owns the microphone, the speaker and the WebRTC
 * peer. It lives outside the screens, so opening another chat never drops it.
 * The daemon hangs up once renewals stop (src/omp/child/call.rs).
 */
import { nativeCallPlugin, type AudioRoutes, type NativeCallPlugin } from "../platform/native-call";
import { isNativeShell } from "../platform/native-shell";

export type CallActivity = "listening" | "working" | "speaking";

export interface CallSnapshot {
  /** `reconnecting`: the network changed under a live call, and it is being placed again. */
  status: "idle" | "connecting" | "live" | "reconnecting";
  sessionPath: string | null;
  activity: CallActivity;
  muted: boolean;
  /** The words being said, by whoever spoke last. */
  caption: { role: "user" | "assistant"; text: string } | null;
  /** Epoch ms the call first connected. */
  startedAt: number | null;
  /** Where the sound goes, when Android offers a choice. */
  routes: AudioRoutes | null;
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
  status: "idle", sessionPath: null, activity: "listening", muted: false, caption: null, startedAt: null, routes: null,
};

const RENEW_MS = 10_000;
/** Matches the daemon's lease: past this it has hung up, whatever this side believes. */
const LEASE_MS = 45_000;
const CONNECT_MS = 20_000;
const ICE_GATHER_MS = 2_000;
const LEVEL_MS = 100;
/** A blip heals itself within this; a phone that left its Wi-Fi does not. */
const DROP_MS = 4_000;
const REDIAL_MS = 60_000;
const REDIAL_GAP_MS = 2_000;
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

const NO_CONNECTION = "The call couldn’t connect. Check your network and try again.";

/** One connection to the voice service. A call that changes network uses several. */
class Link {
  readonly peer = new RTCPeerConnection();
  callId: string | null = null;
  timers: number[] = [];

  constructor(private readonly line: Line) {}

  /** Hangs up too, unless the call itself was replaced already. */
  close(): void {
    for (const timer of this.timers) window.clearInterval(timer);
    this.peer.onconnectionstatechange = null;
    this.peer.ontrack = null;
    this.peer.close();
    if (this.callId) void this.line.api.endCall(this.line.sessionPath, this.callId).catch(() => undefined);
    this.callId = null;
  }
}

let lines = 0;

/** One call's browser resources, released together. */
class Line {
  readonly speaker = new Audio();
  link: Link | null = null;
  readonly id = ++lines;
  /** Android's side of the call, from the moment it is asked. */
  native: NativeCallPlugin | null = null;
  microphone: MediaStream | null = null;
  context: AudioContext | null = null;
  input: () => number = silent;
  output: () => number = silent;
  meterTimer: number | undefined;
  screen: { release(): Promise<void> } | null = null;
  closed = false;

  constructor(readonly api: CallApi, readonly sessionPath: string) {}

  close(): void {
    this.closed = true;
    window.clearInterval(this.meterTimer);
    this.link?.close();
    this.releaseMicrophone();
    void this.native?.end().catch(() => undefined);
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
    // Before the microphone: Android asks for it here, and may refuse the call.
    await this.handToAndroid(line);
    if (line.closed) return;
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
    await this.dial(line);
    if (line.closed) return;
    this.set({ status: "live", startedAt: Date.now() });
    void line.native?.connected().catch(() => undefined);
    line.meterTimer = window.setInterval(() => {
      this.level.input = this.snapshot.muted ? 0 : line.input();
      this.level.output = line.output();
      this.updateActivity();
    }, LEVEL_MS);
    if (!line.native) void this.keepScreenOn(line);
  }

  private async handToAndroid(line: Line): Promise<void> {
    const plugin = nativeCallPlugin();
    if (!plugin) return;
    this.listen(plugin);
    line.native = plugin;
    const { carried } = await plugin.start({ id: line.id });
    // Ended behind the permission question: Android placed the call after that.
    if (line.closed) { void plugin.end().catch(() => undefined); return; }
    if (!carried) { line.native = null; return; }
    if (this.snapshot.muted) void plugin.setMuted({ muted: true }).catch(() => undefined);
  }

  private listening = false;

  private listen(plugin: NativeCallPlugin): void {
    if (this.listening) return;
    this.listening = true;
    void plugin.addListener("callEnded", ({ id }) => {
      if (this.line?.id !== id) return;
      // Android has already dropped it.
      this.line.native = null;
      this.end();
    });
    void plugin.addListener("callMuted", ({ id, muted }) => {
      if (this.line?.id !== id) return;
      this.set({ muted });
      this.applyMute(this.line);
    });
    void plugin.addListener("callRoutes", ({ id, options, current }) => {
      if (this.line?.id === id) this.set({ routes: { options, current } });
    });
  }

  /** Place the call: offer, answer, connected. Throws when it cannot. */
  private async dial(line: Line): Promise<void> {
    const link = new Link(line);
    line.link = link;
    const { peer } = link;
    for (const track of line.microphone!.getAudioTracks()) peer.addTrack(track, line.microphone!);
    peer.createDataChannel("oai-events");
    peer.ontrack = ({ streams: [stream] }) => {
      if (!stream || line.closed) return;
      line.speaker.srcObject = stream;
      void line.speaker.play().catch(() => undefined);
      line.output = meter(line.context!, stream);
    };
    await peer.setLocalDescription(await peer.createOffer());
    await gathered(peer);
    if (line.closed) return;
    const { callId, sdpAnswer } = await line.api.startCall(line.sessionPath, peer.localDescription!.sdp);
    link.callId = callId;
    // Ended meanwhile: this closes the call omp has just opened.
    if (line.closed) { link.close(); return; }
    const connected = this.connected(link);
    await peer.setRemoteDescription({ type: "answer", sdp: sdpAnswer });
    await connected;
    if (!line.closed) this.watch(line, link);
  }

  private connected({ peer }: Link): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = window.setTimeout(() => reject(new Error(NO_CONNECTION)), CONNECT_MS);
    peer.onconnectionstatechange = () => {
      // `closed` settles an attempt the user cancelled; its caller checks for that.
      if (peer.connectionState === "connected") resolve();
      else if (peer.connectionState === "failed") reject(new Error(NO_CONNECTION));
      else return;
      window.clearTimeout(timer);
    };
    return promise;
  }

  /** Keep a connected call alive, and notice when it is not. */
  private watch(line: Line, link: Link): void {
    const gone = () => line.closed || line.link !== link;
    const { peer } = link;
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "failed") void this.redial(line, link);
      else if (peer.connectionState === "disconnected") {
        link.timers.push(window.setTimeout(() => {
          if (peer.connectionState !== "connected") void this.redial(line, link);
        }, DROP_MS));
      }
    };
    let renewedAt = Date.now();
    link.timers.push(window.setInterval(() => {
      void line.api.renewCall(line.sessionPath, link.callId!).then((status) => {
        if (gone()) return;
        // `lost`: the daemon hung up while this side was out of reach.
        if (!status.active && status.reason === "lost") { void this.redial(line, link); return; }
        if (!status.active) { this.finish(line, endNotice(status.reason, status.error)); return; }
        renewedAt = Date.now();
        this.phase = status.phase;
      }, () => {
        // One lost renewal is a blip; a whole lease means the daemon hung up.
        if (!gone() && Date.now() - renewedAt > LEASE_MS) void this.redial(line, link);
      });
    }, RENEW_MS));
  }

  /**
   * The phone moved to another network, which ends a WebRTC connection made
   * with one offer. Place the call again in the same chat: omp gives the new
   * one the conversation so far. The microphone and Android's call stay up.
   */
  private async redial(line: Line, dropped: Link): Promise<void> {
    if (line.closed || line.link !== dropped) return;
    dropped.close();
    line.link = null;
    line.output = silent;
    this.phase = "connecting";
    this.set({ status: "reconnecting" });
    const limit = window.setTimeout(() => this.finish(line, "The call lost its connection."), REDIAL_MS);
    for (;;) {
      try {
        await this.dial(line);
        window.clearTimeout(limit);
        if (!line.closed) this.set({ status: "live" });
        return;
      } catch {
        if (line.closed) return;
        const failed = line.link as Link | null;
        failed?.close();
        line.link = null;
      }
      await new Promise((resolve) => window.setTimeout(resolve, REDIAL_GAP_MS));
      if (line.closed) return;
    }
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
      const link = line.link;
      if (!link?.callId) return;
      void line.api.renewCall(line.sessionPath, link.callId).then((status) => {
        if (!line.closed && line.link === link && !status.active) this.finish(line, endNotice(status.reason, status.error));
      }, () => undefined);
    }
  }

  toggleMute = (): void => {
    if (!this.line) return;
    this.set({ muted: !this.snapshot.muted });
    this.applyMute(this.line);
    void this.line.native?.setMuted({ muted: this.snapshot.muted }).catch(() => undefined);
  };

  setRoute(id: string): void {
    void this.line?.native?.setRoute({ id }).catch(() => undefined);
  }

  private applyMute(line: Line): void {
    for (const track of line.microphone?.getAudioTracks() ?? []) track.enabled = !this.snapshot.muted;
  }

  end = (): void => {
    if (this.line) this.finish(this.line, null);
  };

  private finish(line: Line, notice: string | null): void {
    if (line.closed) return;
    line.close();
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
      if (this.line && !this.line.native && this.snapshot.status === "live") void this.keepScreenOn(this.line);
      return;
    }
    // Android freezes a hidden page, microphone included, unless it carries
    // the call. A browser tab keeps talking in the background.
    if (isNativeShell() && !this.line?.native) this.leave();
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

/** omp takes one complete offer, so wait briefly for the network candidates. */
function gathered(peer: RTCPeerConnection): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = () => {
    window.clearTimeout(timer);
    peer.removeEventListener("icegatheringstatechange", check);
    resolve();
  };
  const check = () => { if (peer.iceGatheringState === "complete") done(); };
  const timer = window.setTimeout(done, ICE_GATHER_MS);
  peer.addEventListener("icegatheringstatechange", check);
  return promise;
}

export const voiceCall = new VoiceCall();
