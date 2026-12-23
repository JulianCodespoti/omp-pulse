/**
 * Android's side of a voice call (VoiceCallPlugin.java). The app registers the
 * call with the phone, so a car or headset treats it as one, and holds the
 * microphone while the screen is locked. The page still carries the audio.
 */
export type AudioRouteKind = "phone" | "speaker" | "headset" | "bluetooth";
export interface AudioRoute { id: string; name: string; kind: AudioRouteKind }
export interface AudioRoutes { options: AudioRoute[]; current: string }

export interface NativeCallEvents {
  /** Hung up from the car or the notification, or a phone call took over. */
  callEnded: (event: { id: number }) => void;
  callMuted: (event: { id: number; muted: boolean }) => void;
  callRoutes: (event: { id: number } & AudioRoutes) => void;
  /** "Call omp" was tapped on the home screen. Kept until something listens. */
  callRequested: () => void;
}

export interface NativeCallPlugin {
  /** `carried: false` before Android 14: the call lives only while the page is on screen. */
  start(options: { id: number }): Promise<{ carried: boolean }>;
  connected(): Promise<void>;
  setMuted(options: { muted: boolean }): Promise<void>;
  setRoute(options: { id: string }): Promise<void>;
  end(): Promise<void>;
  addListener<E extends keyof NativeCallEvents>(event: E, listener: NativeCallEvents[E]): Promise<{ remove(): Promise<void> }>;
}

/** Absent in a browser. */
export function nativeCallPlugin(): NativeCallPlugin | undefined {
  return (window as Window & { Capacitor?: { Plugins?: { OmpCall?: NativeCallPlugin } } }).Capacitor?.Plugins?.OmpCall;
}
