import { useEffect, type ReactNode } from "react";
import { voiceCall } from "../../runtime/voice-call";
import { showToast } from "../Notices";

/** A call belongs to one pairing: replacing it hangs up and releases the microphone. */
export function CallScope({ children }: { children: ReactNode }) {
  useEffect(() => {
    voiceCall.onNotice = (message) => showToast(message, "warn", undefined, { group: "voice-call" });
    return voiceCall.end;
  }, []);
  return children;
}
