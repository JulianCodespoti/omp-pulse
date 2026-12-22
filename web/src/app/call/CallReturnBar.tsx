import { PhoneOffIcon } from "lucide-react";
import type { JSX } from "react";
import { Button } from "@/components/ui/button";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { voiceCall } from "../../runtime/voice-call";
import { sessionTitle } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { CallOrb } from "./CallOrb";
import { CallTimer } from "./CallTimer";
import { callLabel, useCall } from "./use-call";

/** Shown wherever the call's own chat is not: the way back to it, or out of it. */
export function CallReturnBar({ store, openPath, onReturn }: {
  store: OmpStoreApi;
  openPath: string | null;
  onReturn: (path: string) => void;
}): JSX.Element | null {
  const call = useCall();
  const summary = useStoreValue(store, (state) => state.sessions.find((row) => row.path === call.sessionPath));
  const path = call.sessionPath;
  if (!path || path === openPath) return null;
  return (
    <div data-testid="call-return-bar" className="flex min-h-12 shrink-0 items-center gap-1 border-t border-hairline/70 bg-background pl-4 pr-2">
      <button
        type="button"
        onClick={() => onReturn(path)}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <CallOrb call={call} small />
        <span className="min-w-0 flex-1 truncate text-ui">
          <span className="sr-only">Return to call: </span>
          <span className="font-medium">{callLabel(call)}</span>
          {summary ? <span className="text-muted-foreground"> · {sessionTitle(summary)}</span> : null}
        </span>
        {call.startedAt ? <CallTimer startedAt={call.startedAt} /> : null}
      </button>
      <Button type="button" variant="ghost" size="icon" className="size-11 text-danger" aria-label="End call" onClick={voiceCall.end}>
        <PhoneOffIcon aria-hidden />
      </Button>
    </div>
  );
}
