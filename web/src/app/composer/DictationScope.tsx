import { createContext, useLayoutEffect, useState, type ReactNode } from "react";
import { DictationCapture } from "../../runtime/dictation-capture";

export const Microphone = createContext<DictationCapture | null>(null);

/** A chat remount should not switch off the microphone or redirect its words.
 * Replacing the pairing, on the other hand, must release it immediately. */
export function DictationScope({ children }: { children: ReactNode }) {
  const [capture] = useState(() => new DictationCapture());
  useLayoutEffect(() => capture.cancel, [capture]);
  return <Microphone.Provider value={capture}>{children}</Microphone.Provider>;
}
