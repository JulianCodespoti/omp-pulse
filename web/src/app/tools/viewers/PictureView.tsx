import { useContext, useEffect, useState } from "react";

import { CommentPill } from "@/app/comments/CommentPill";
import { FileSubject } from "@/app/comments/comment-host";
import { ImageViewer } from "@/app/parts/ImageViewer";
import { Notice } from "@/app/ui/Notice";

/** An object URL for as long as this blob is on screen; null until it exists. */
export function useBlobUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return;
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => {
      URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [blob]);
  return url;
}

/** A picture at the reader's width; a tap opens it full screen, where it zooms. */
export function PictureView({ blob, name, width, part }: {
  blob: Blob;
  name: string;
  width?: number;
  /** Which picture of the document around it this is; without it, the picture is the file. */
  part?: string;
}) {
  const url = useBlobUrl(blob);
  const [open, setOpen] = useState<"look" | "comment" | null>(null);
  const file = useContext(FileSubject);
  const subject = file && (part === undefined ? { ...file, exact: true } : { ...file, key: `${file.key}#${part}`, part: name });
  const [broken, setBroken] = useState(false);
  if (broken) return <Notice tone="warning" testId="file-image-broken">This picture is damaged or in a format this device can’t show.</Notice>;
  if (!url) return null;
  return (
    <>
      {/* Not a div: a Word document puts its pictures inside paragraphs. */}
      <span className="relative mx-auto block w-fit max-w-full">
        <button
          type="button"
          aria-label={`Open ${name} full screen`}
          data-testid="file-image"
          onClick={() => setOpen("look")}
          className="block max-w-full overflow-hidden rounded-lg border border-hairline bg-surface-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <img src={url} alt={name} decoding="async" draggable={false} onError={() => setBroken(true)}
            style={width ? { width } : undefined} className="block h-auto max-w-full" />
        </button>
        {/* A document's pictures can be as small as an icon: those are commented on full screen only. */}
        {part === undefined ? <CommentPill subject={subject} label="Comment" onClick={() => setOpen("comment")} /> : null}
      </span>
      <ImageViewer src={url} alt={name} mimeType={blob.type || "image/png"} subject={subject} startCommenting={open === "comment"}
        open={open !== null} onOpenChange={(next) => setOpen(next ? "look" : null)} />
    </>
  );
}
