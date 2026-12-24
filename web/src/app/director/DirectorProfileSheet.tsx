import { BookmarkIcon, CheckIcon, RotateCcwIcon, SparklesIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { showErrorToast, showToast } from "../Notices";
import { openWorkspace } from "../nav/panels";
import { Row, RowGroup } from "../ui/Row";
import { BottomSheet, ConfirmSheet } from "../ui/Sheet";
import { useDirector } from "./DirectorScope";
import { DotOrb } from "./DotOrb";
import { DOT_ACCENTS, fleetSubtitle } from "./director-state";
import { useDirectorMemory } from "./knowledge";

export interface DirectorProfileSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  modelLabel?: string;
  onOpenModelPicker: () => void;
}

/**
 * Opened by tapping the floating DotsHeaderName pill in Director's header.
 * Lets the user customise Director's Dot accent colour (ChatGPT c930 palette),
 * switch model/thinking level, and start a fresh conversation.
 */
export function DirectorProfileSheet({
  open,
  onOpenChange,
  modelLabel,
  onOpenModelPicker,
}: DirectorProfileSheetProps): JSX.Element {
  const director = useDirector();
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);

  const accent = director?.accent ?? "blue";
  const fleet = director?.fleet ?? { total: 0, running: 0, awaiting: 0 };
  const working = Boolean(director?.working);
  const rules = useDirectorMemory(open).data?.rules ?? [];
  const inForce = rules.filter((rule) => rule.state === "active").length;
  const suggested = rules.filter((rule) => rule.state === "suggested").length;

  const handleReset = async () => {
    if (!director || resetting) return;
    setResetting(true);
    try {
      await director.resetSession();
      setConfirmReset(false);
      onOpenChange(false);
      showToast("Started a fresh Director conversation", "success");
    } catch (error) {
      showErrorToast(error instanceof Error ? error.message : "Could not reset Director.");
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <BottomSheet
        open={open}
        onOpenChange={onOpenChange}
        title="Director"
        testId="director-profile-sheet"
      >
        <div className="flex flex-col gap-5 pb-4">
          <div className="flex flex-col items-center gap-2.5 pt-1 text-center">
            <DotOrb size="lg" accent={accent} working={working} />
            <div>
              <div className="text-title font-semibold text-foreground">Director</div>
              <div className="text-meta text-muted-foreground">
                {fleetSubtitle(fleet, working)}
              </div>
            </div>
          </div>

          <section aria-label="Accent colour" className="flex flex-col gap-2">
            <h3 className="px-1 text-meta font-medium text-muted-foreground">Colour</h3>
            <div
              data-testid="director-accent-picker"
              className="flex items-center justify-between gap-2 rounded-lg bg-surface-1 px-3 py-2.5 ring-1 ring-inset ring-border-subtle"
            >
              {DOT_ACCENTS.map((preset) => {
                const selected = preset.id === accent;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`dot-accent-${preset.id}`}
                    aria-label={preset.label}
                    aria-pressed={selected}
                    onClick={() => {
                      haptic("light");
                      director?.setAccent(preset.id);
                    }}
                    className={cn(
                      "pressable relative flex size-9 items-center justify-center rounded-full outline-none transition-transform duration-[var(--dur-fast)] active:scale-90 focus-visible:ring-2 focus-visible:ring-ring",
                      selected && "ring-2 ring-foreground ring-offset-2 ring-offset-surface-1",
                    )}
                    style={{
                      background: `radial-gradient(circle at 32% 28%, ${preset.orbCore} 0%, ${preset.orbMid} 45%, ${preset.orbEdge} 100%)`,
                    }}
                  >
                    {selected ? <CheckIcon aria-hidden className="size-4 text-white drop-shadow" strokeWidth={2.6} /> : null}
                  </button>
                );
              })}
            </div>
          </section>

          <RowGroup>
            <Row
              leading={<BookmarkIcon className="size-5 text-muted-foreground" />}
              title="What Director knows"
              subtitle={[
                `${inForce} ${inForce === 1 ? "rule" : "rules"}`,
                suggested > 0 ? `${suggested} to answer` : "",
              ].filter(Boolean).join(" · ")}
              data-testid="director-rules-row"
              onClick={() => {
                onOpenChange(false);
                openWorkspace("rules");
              }}
            />
            <Row
              leading={<SparklesIcon className="size-5 text-muted-foreground" />}
              title="Model & thinking"
              subtitle={modelLabel || "Choose a model"}
              data-testid="director-model-row"
              onClick={() => {
                onOpenChange(false);
                onOpenModelPicker();
              }}
            />
            <Row
              leading={<RotateCcwIcon className="size-5 text-muted-foreground" />}
              title="Start fresh conversation"
              subtitle="Archives the current Director thread and starts clean"
              data-testid="director-reset-row"
              onClick={() => setConfirmReset(true)}
            />
          </RowGroup>

          <div className="rounded-lg bg-surface-1/70 px-3.5 py-3 text-meta leading-relaxed text-muted-foreground ring-1 ring-inset ring-border-subtle">
            Director can read and search all of your chats, write your next message, send or steer
            on your behalf, start new chats, stop busy runs, answer pending questions, and inspect
            git changes. It learns from what you tell it to remember and from the rules you agree to.
          </div>
        </div>
      </BottomSheet>

      <ConfirmSheet
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="Start fresh Director conversation?"
        description="Your existing Director history stays saved on disk, and Director begins a clean thread while keeping access to all your chats."
        confirmLabel={resetting ? "Starting…" : "Start fresh"}
        tone="primary"
        confirmTestId="director-reset-confirm"
        onConfirm={() => void handleReset()}
      />
    </>
  );
}
