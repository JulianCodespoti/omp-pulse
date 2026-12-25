import { MessageCircleQuestionMarkIcon, MessageSquareIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useState, type JSX } from "react";

import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { readPairingToken } from "@/platform/browser-storage";
import { haptic } from "@/platform/haptic";
import { relativeTime } from "../session-format";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { Notice } from "../ui/Notice";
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
      title="Chats"
      testId="director-fleet-sheet"
      headerActions={<IconAction Icon={RefreshCwIcon} label="Refresh" className={cn("mr-1.5", loading && "[&_svg]:animate-spin")} disabled={loading} onClick={() => void load()} />}
    >
      <div className="flex flex-col gap-6 pb-4">
        {loading && chats.length === 0 ? (
          <div className="flex justify-center py-8 text-tertiary">
            <Spinner size={20} label="Loading chats" />
          </div>
        ) : error ? (
          <Notice tone="danger" action={{ label: "Retry", onClick: () => void load() }}>{error}</Notice>
        ) : sections.length === 0 ? (
          <EmptyState icon={<MessageSquareIcon />} title="No chats yet" />
        ) : (
          sections.map((section) => (
            <section key={section.key} aria-label={section.label}>
              <h3 className="px-4 pb-2 text-ui font-medium text-muted-foreground">
                {section.label}
              </h3>
              <div className="divide-y divide-hairline rounded-xl bg-card px-4">
                {section.items.map((chat) => (
                  <div
                    key={chat.path}
                    data-testid="director-fleet-row"
                    className="flex min-w-0 items-center gap-3 py-2.5"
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
                      className="-my-1.5 flex min-h-11 min-w-0 flex-1 flex-col justify-center text-left outline-none"
                      onClick={() => {
                        haptic("light");
                        onOpenChange(false);
                        director?.openChat(chat.path);
                      }}
                    >
                      <span className="truncate text-row text-foreground">
                        {chat.title}
                      </span>
                      <span className="truncate text-note text-tertiary">
                        {[
                          chat.project,
                          chat.activeAt ? relativeTime(chat.activeAt) : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </button>
                    <IconAction
                      Icon={MessageCircleQuestionMarkIcon}
                      label={`Ask Director about ${chat.title}`}
                      data-testid="director-fleet-ask"
                      onClick={() => {
                        haptic("light");
                        onOpenChange(false);
                        onMentionChat(chat);
                      }}
                    />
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
