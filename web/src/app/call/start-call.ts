import { haptic } from "../../platform/haptic";
import { readPairingToken } from "../../platform/browser-storage";
import { stopSpeaking } from "../../platform/speech";
import { DaemonApi } from "../../runtime/rpc-client";
import { callSupported, voiceCall } from "../../runtime/voice-call";

/** The one way into a call, for `/live` and Android's **Call omp**. Returns why it cannot start, or null. */
export function startCall(sessionPath: string | null): string | null {
  if (!callSupported()) return "Voice calls need a microphone and a secure (HTTPS) connection.";
  if (voiceCall.getSnapshot().status !== "idle") return "You’re already in a call. End it first.";
  if (!sessionPath?.endsWith(".jsonl")) return "Send a first message, then start a call.";
  haptic("light");
  stopSpeaking();
  void voiceCall.start(new DaemonApi(readPairingToken() ?? ""), sessionPath);
  return null;
}
