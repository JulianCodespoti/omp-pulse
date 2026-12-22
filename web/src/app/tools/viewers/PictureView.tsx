import { useEffect, useState } from "react";

import { ImageViewer } from "@/app/parts/ImageViewer";
import { Notice } from "@/app/ui/Notice";
import { cn } from "@/lib/utils";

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
export function PictureView({ blob, name, width, className }: { blob: Blob; name: string; width?: number; className?: string }) {
  const url = useBlobUrl(blob);
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  if (broken) return <Notice tone="warning" testId="file-image-broken">This picture is damaged or in a format this device can’t show.</Notice>;
  if (!url) return null;
  return (
    <>
      <button
        type="button"
        aria-label={`Open ${name} full screen`}
        data-testid="file-image"
        onClick={() => setOpen(true)}
        className={cn("mx-auto block max-w-full overflow-hidden rounded-lg border border-hairline bg-surface-2 outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}
      >
        <img src={url} alt={name} decoding="async" draggable={false} onError={() => setBroken(true)}
          style={width ? { width } : undefined} className="block h-auto max-w-full" />
      </button>
      <ImageViewer src={url} alt={name} mimeType={blob.type || "image/png"} open={open} onOpenChange={setOpen} />
    </>
  );
}
