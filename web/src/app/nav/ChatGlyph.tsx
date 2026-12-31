import { CheckIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { StatusRing } from "../ui/Status";
import { chatIcons, type ChatBadge, type IconName } from "./chat-icons";

/** The mark belongs to the turn. The underlying drawing belongs to the chat. */
export function ChatGlyph({ name, badge }: { name: IconName; badge: ChatBadge }) {
  const [Glyph] = chatIcons[name];
  return (
    <span aria-hidden className="relative flex size-[16px] shrink-0">
      <Glyph size={16} strokeWidth={1.75} />
      {badge && (
        <span data-badge={badge} className={cn(
          "absolute -top-[3px] left-[calc(100%+1px)] inline-flex size-[10px] items-center justify-center rounded-full text-[9px] leading-none font-bold text-background",
          badge === "done" && "text-success", badge === "ask" && "bg-dot-warning", badge === "stopped" && "bg-dot-danger",
          badge === "unread" && "mt-[2px] ml-[2px] size-[6px] bg-dot-unread",
        )}>
          {badge === "working" && <StatusRing className="scale-[0.8]" />}
          {badge === "done" && <CheckIcon size={10} strokeWidth={3} />}
          {badge === "ask" && "?"}
          {badge === "stopped" && "!"}
        </span>
      )}
    </span>
  );
}
