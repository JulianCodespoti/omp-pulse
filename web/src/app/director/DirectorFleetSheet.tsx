import { ArrowUpRightIcon, MessageSquareIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useState, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { readPairingToken } from "@/platform/browser-storage";
import { haptic } from "@/platform/haptic";
import { relativeTime } from "../session-format";
import { BottomSheet } from "../ui/Sheet";
import { StatusDot } from "../ui/Status";
import { useDirector } from "./DirectorScope";
import { fetchDirectorFleet, type DirectorFleetChat } from "./director-state";

export interface DirectorFleetSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Inserts a chat reference into Director's composer. */
  onMentionChat: (chat: DirectorFleetChat) => void;
}

/**
 * Live Fleet sheet opened from the right button in DirectorHeader.
 * Shows every active, awaiting and recent chat so you can jump straight to one
 * or drop a reference into Director's message box.
 */
export function DirectorFleetSheet({
  open,
  onOpenChange,
  onMentionChat,
}: DirectorFleetSheetProps): JSX.Element {
  const director = useDirector();
  const [chats, setChats] = useState<DirectorFleetChat[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const token = readPairingToken() ?? "";
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchDirectorFleet(token);
      setChats(res.chats ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load chats.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const awaiting = chats.filter((c) => c.awaiting);
  const running = chats.filter((c) => !c.awaiting && c.running);
  const recent = chats.filter((c) => !c.awaiting && !c.running);

  const sections = [
    { key: "awaiting", label: "Needs you", items: awaiting },
    { key: "running", label: "Running", items: running },
    { key: "recent", label: "Recent", items: recent },
  ].filter((s) => s.items.length > 0);

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Your chats"
      testId="director-fleet-sheet"
    >
      <div className="flex flex-col gap-4 pb-4">
        <div className="flex items-center justify-between px-1">
          <p className="text-meta text-muted-foreground">
            Director can read and message any of these chats.
          </p>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Refresh chats"
            disabled={loading}
            onClick={() => void load()}
            className="size-9 rounded-full"
          >
            <RefreshCwIcon className={cn("size-4", loading && "animate-spin")} />
          </Button>
        </div>

        {loading && chats.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-8 text-meta text-muted-foreground">
            <Spinner size={16} label={null} />
            <span>Loading chats…</span>
          </div>
        ) : error ? (
          <div className="rounded-xl bg-danger/10 px-3.5 py-3 text-ui text-danger">{error}</div>
        ) : sections.length === 0 ? (
          <div className="py-8 text-center text-ui text-muted-foreground">
            No coding chats yet. Ask Director to start one for you.
          </div>
        ) : (
          sections.map((section) => (
            <section key={section.key} aria-label={section.label} className="flex flex-col gap-1.5">
              <h3 className="px-1 text-meta font-semibold text-muted-foreground">
                {section.label} · {section.items.length}
              </h3>
              <div className="flex flex-col gap-1.5">
                {section.items.map((chat) => (
                  <div
                    key={chat.path}
                    data-testid="director-fleet-row"
                    className="flex min-w-0 items-center gap-2.5 rounded-lg bg-surface-1 px-3 py-2.5 ring-1 ring-inset ring-border-subtle"
                  >
                    {chat.awaiting || chat.running ? (
                      <StatusDot
                        tone={chat.awaiting ? "warning" : "running"}
                        size={8}
                      />
                    ) : (
                      <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground/40" />
                    )}
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 flex-col text-left outline-none"
                      onClick={() => {
                        haptic("light");
                        onOpenChange(false);
                        director?.openChat(chat.path);
                      }}
                    >
                      <span className="truncate text-ui font-medium text-foreground">
                        {chat.title}
                      </span>
                      <span className="truncate text-meta text-muted-foreground">
                        {[
                          chat.project,
                          chat.activeAt ? relativeTime(chat.activeAt) : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid="director-fleet-ask"
                      aria-label={`Ask Director about ${chat.title}`}
                      onClick={() => {
                        haptic("light");
                        onOpenChange(false);
                        onMentionChat(chat);
                      }}
                      className="pressable inline-flex h-8 items-center gap-1 rounded-full bg-surface-2 px-2.5 text-[0.75rem] font-medium text-foreground ring-1 ring-inset ring-border-subtle active:bg-surface-3"
                    >
                      <MessageSquareIcon aria-hidden className="size-3.5" />
                      <span>Ask</span>
                    </button>
                    <button
                      type="button"
                      data-testid="director-fleet-open"
                      aria-label={`Open ${chat.title}`}
                      onClick={() => {
                        haptic("light");
                        onOpenChange(false);
                        director?.openChat(chat.path);
                      }}
                      className="pressable flex size-8 items-center justify-center rounded-full bg-surface-2 text-foreground ring-1 ring-inset ring-border-subtle active:bg-surface-3"
                    >
                      <ArrowUpRightIcon aria-hidden className="size-4" />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </BottomSheet>
  );
}
