import { MicIcon, MicOffIcon, PhoneOffIcon } from "lucide-react";
import type { JSX } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { voiceCall, type CallSnapshot } from "../../runtime/voice-call";
import { COMPOSER_CARD_CLASS } from "../composer/composer-card";
import { CallOrb } from "./CallOrb";
import { CallRoute } from "./CallRoute";
import { CallTimer } from "./CallTimer";
import { callLabel } from "./use-call";

/** Takes the message box's place during a call, so the chat stays readable above it. */
export function CallBar({ call }: { call: CallSnapshot }): JSX.Element {
  const { caption, muted, routes, startedAt } = call;
  return (
    <section aria-label="Voice call" data-testid="call-bar" className={cn(COMPOSER_CARD_CLASS, "gap-2 p-3")}>
      <div className="flex min-w-0 items-center gap-3">
        <CallOrb call={call} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span role="status" data-testid="call-status" className="truncate text-ui font-medium">{callLabel(call)}</span>
            {startedAt ? <CallTimer startedAt={startedAt} /> : null}
          </div>
        </div>
        {routes && routes.options.length > 1 ? <CallRoute routes={routes} /> : null}
        <Button
          type="button" variant="secondary" size="icon" className="size-11 rounded-full"
          aria-label="Mute microphone" aria-pressed={muted} data-testid="call-mute"
          onClick={() => { haptic("selection"); voiceCall.toggleMute(); }}
        >
          {muted ? <MicOffIcon aria-hidden className="text-warning" /> : <MicIcon aria-hidden />}
        </Button>
        <Button
          type="button" variant="danger" size="icon" className="size-11 rounded-full"
          aria-label="End call" data-testid="call-end"
          onClick={() => { haptic("light"); voiceCall.end(); }}
        >
          <PhoneOffIcon aria-hidden />
        </Button>
      </div>
      {caption ? (
        // The newest words matter: a long turn shows its end.
        <div data-testid="call-caption" className="flex max-h-10 px-1 flex-col justify-end overflow-hidden text-meta text-muted-foreground">
          <p className="break-words [overflow-wrap:anywhere]">
            <span className="sr-only">{caption.role === "user" ? "You: " : "omp: "}</span>
            {caption.role === "user" ? `“${caption.text}”` : caption.text}
          </p>
        </div>
      ) : null}
    </section>
  );
}
