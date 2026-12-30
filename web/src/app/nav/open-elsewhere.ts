import { useCallback, useRef, useState } from "react";

import type { OmpSessionSummary } from "../../domain/protocol";
import { getOmpLocal, openChatOnComputer } from "../../platform/local-mode";
import { track } from "../../platform/telemetry";
import type { Route } from "./transition";
import { showToast } from "../Notices";
import { useMachineSwitch } from "../use-machine-switch";
import { chatKey, type OtherComputer } from "./other-chats";
import { closePanels } from "./panels";

/** The other computer's page is there sooner than this, unless it has yet to load. */
const OPENING_NOTE_MS = 300;

/** Opens a chat of another computer, on that computer's page. `opening`: the `chatKey` of the one that takes a while. */
export function useOpenElsewhere(): { opening: string | null; pending: string | null; openElsewhere: (session: OmpSessionSummary, computer: OtherComputer, via?: Route) => void } {
  const [opening, setOpening] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const note = useRef(0);
  const changeMachine = useMachineSwitch();
  const openElsewhere = useCallback((session: OmpSessionSummary, computer: OtherComputer, via: Route = "director") => {
    const bridge = getOmpLocal();
    if (!bridge) return;
    if (note.current) { track("transition.repeat"); return; }
    setPending(chatKey(session, computer));
    note.current = window.setTimeout(() => setOpening(chatKey(session, computer)), OPENING_NOTE_MS);
    const over = () => {
      window.clearTimeout(note.current);
      note.current = 0;
      setOpening(null);
      setPending(null);
    };
    changeMachine(() => openChatOnComputer(bridge, computer.url, session.path), (refusal) => {
      over();
      showToast(refusal, "error");
    }, () => {
      // This page stays behind the other one, and is a chat again when somebody comes back.
      over();
      closePanels();
    }, { url: computer.url, path: session.path, via });
  }, [changeMachine]);
  return { opening, pending, openElsewhere };
}
