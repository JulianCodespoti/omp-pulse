import { XIcon } from "lucide-react";
import { useRef, useState, type JSX, type RefObject } from "react";

import { Stage, StageAction, StageBar } from "@/app/ui/Stage";
import type { PageLink } from "@/domain/page-link";
import { LivePage } from "./LivePage";
import { PreviewStart } from "./PreviewStart";
import { usePreviewServers } from "./use-preview-servers";

/**
 * A page on the computer, live and over the whole screen: a dev server's, or an
 * HTML file that an agent wrote. The one place that shows either, whether a link
 * in the chat, the chip under its header or Chat settings opened it.
 */
export function PageStudio({ open, onOpenChange, target = null, sessionPath = null }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What to open; without it the person chooses from what runs. */
  target?: PageLink | null;
  /** The chat it belongs to: its comments go there, and a file is looked up from there. */
  sessionPath?: string | null;
}): JSX.Element {
  const leave = useRef<(() => void) | null>(null);
  return (
    <Stage
      open={open}
      title={target ? `Live preview of ${target.label}` : "Live preview"}
      // Back and Escape leave commenting first, and the page after it.
      onOpenChange={(next) => { if (!next && leave.current) leave.current(); else onOpenChange(next); }}
    >
      <Studio key={target?.label} target={target} session={sessionPath} leave={leave} onClose={() => onOpenChange(false)} />
    </Stage>
  );
}

function Studio({ target, session, leave, onClose }: {
  target: PageLink | null;
  session: string | null;
  leave: RefObject<(() => void) | null>;
  onClose: () => void;
}) {
  const [link, setLink] = useState(target);
  const servers = usePreviewServers(link ? null : session, null);
  if (link) return (
    <LivePage key={link.kind === "port" ? `${link.port}${link.path}` : link.path} link={link} session={session} leave={leave} onLink={setLink} onClose={onClose} />
  );
  return (
    <>
      <PreviewStart servers={servers} onOpen={setLink} />
      <StageBar edge="bottom">
        <StageAction Icon={XIcon} label="Close preview" data-testid="preview-close" onClick={onClose} />
      </StageBar>
    </>
  );
}
