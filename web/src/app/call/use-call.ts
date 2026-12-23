import { useSyncExternalStore } from "react";
import { voiceCall, type CallSnapshot } from "../../runtime/voice-call";

export function useCall(): CallSnapshot {
  return useSyncExternalStore(voiceCall.subscribe, voiceCall.getSnapshot, voiceCall.getSnapshot);
}

const ACTIVITY_LABEL = { listening: "Listening", working: "Working", speaking: "Speaking" } as const;

export function callLabel(call: CallSnapshot): string {
  if (call.status === "connecting") return "Connecting…";
  if (call.status === "reconnecting") return "Reconnecting…";
  if (call.muted && call.activity === "listening") return "Muted";
  return ACTIVITY_LABEL[call.activity];
}
