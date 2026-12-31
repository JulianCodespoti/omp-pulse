import { CheckIcon, CornerDownLeftIcon, SparklesIcon } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { leadsWithCommand } from "../../domain/composer-route";
import { useBackLayer } from "../back-layer";

/** The inline hint shares the editor with the draft. This way back to it
 * stays in the toolbar even when the reader has started writing instead. */
export function ReplyMenu({ card, choices, draft, disabled, onInsert }: {
  card?: RefObject<HTMLFormElement | null>;
  choices: readonly string[];
  draft: string;
  disabled: boolean;
  onInsert: (choice: string) => HTMLTextAreaElement | null;
}) {
  const [open, setOpen] = useState(false);
  const inserted = useRef(false);
  const command = leadsWithCommand(draft);
  useBackLayer(open, { onBack: () => setOpen(false) });
  return (
    <DropdownMenu open={open} onOpenChange={next => {
      if (next) inserted.current = false;
      setOpen(next);
    }}>
      <DropdownMenuTrigger type="button" aria-label="Suggested replies" data-testid="composer-replies"
        className="press-bounce flex size-11 shrink-0 items-center justify-center rounded-full text-primary-text outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="flex size-8 items-center justify-center rounded-full bg-primary-tint">
          <SparklesIcon aria-hidden className="size-[18px]" strokeWidth={1.75} />
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent anchor={card} side="top" sideOffset={10} className="w-80" finalFocus={() => !inserted.current}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{command ? "Finish the command first" : "Add to draft"}</DropdownMenuLabel>
          {choices.map(choice => {
            const included = draft.includes(choice);
            const Icon = included ? CheckIcon : CornerDownLeftIcon;
            return (
              <DropdownMenuItem key={choice} data-testid="composer-reply-choice" disabled={disabled || command || included}
                className="justify-between py-2.5" onClick={event => {
                  const item = event.currentTarget;
                  const editor = onInsert(choice);
                  inserted.current = !!editor;
                  // The menu focuses the tapped item at the end of its click.
                  // Give the caret back after that, not during the click or
                  // hundreds of milliseconds later when the bubble unmounts.
                  if (editor) queueMicrotask(() => {
                    if (editor.isConnected && (document.activeElement === item || document.activeElement === document.body)) {
                      editor.focus({ preventScroll: true });
                    }
                  });
                }}>
                <span className="min-w-0 [overflow-wrap:anywhere]">{choice}</span>
                <Icon aria-hidden className="size-4 text-primary-text" />
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
