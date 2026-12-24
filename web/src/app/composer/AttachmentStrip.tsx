import { PencilIcon, XIcon } from "lucide-react";

import { Spinner } from "@/components/ui/spinner";

import type { DraftAttachment } from "../../runtime/offline-queue";

export interface AttachmentStripProps {
  images: DraftAttachment[];
  onRemove: (index: number) => void;
  /** Optional tap handler to open the touch markup annotator on a photo. */
  onAnnotate?: (index: number) => void;
  max?: number;
  /** Photos in the message, when some of them are shown elsewhere. */
  attached?: number;
  /** Photos still being decoded and files still uploading: one neutral tile each, so a batch shows at once. */
  pendingFiles?: readonly { id: number; name: string; upload?: unknown }[];
  onCancelPending?: (id: number) => void;
}

export function AttachmentStrip({ images, pendingFiles = [], onCancelPending, onRemove, onAnnotate, max = 8, attached = images.length }: AttachmentStripProps) {
  if (images.length === 0 && pendingFiles.length === 0) return null;

  // The count only matters near the limit; below that it is noise.
  const nearLimit = attached >= max - 2;
  return (
    <div className="no-scrollbar flex items-center gap-2 overflow-x-auto" data-testid="attachment-strip">
      {images.map((img, idx) => (
        <div key={`${img.name}-${idx}`} className="relative size-20 shrink-0">
          {onAnnotate ? (
            <button
              type="button"
              aria-label={`Mark up ${img.name}`}
              data-testid="attachment-annotate"
              onClick={() => onAnnotate(idx)}
              className="relative block size-20 overflow-hidden rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <img
                alt={img.name}
                className="size-20 rounded-md bg-surface-2 object-cover"
                src={img.previewUrl}
              />
              <span
                aria-hidden
                className="pointer-events-none absolute bottom-1 left-1 grid size-6 place-items-center rounded-full bg-scrim text-foreground"
              >
                <PencilIcon className="size-3" />
              </span>
            </button>
          ) : (
            <img
              alt={img.name}
              className="size-20 rounded-md bg-surface-2 object-cover"
              src={img.previewUrl}
            />
          )}
          {/* The target covers the tile's top-right corner and stays inside the
              tile: the strip scrolls and would clip anything that hung outside
              it. It stops short of the middle, where a tap marks the picture
              up: at 44px in a 56px tile that tap removed the picture. */}
          <button
            aria-label={`Remove ${img.name}`}
            className="absolute right-0 top-0 flex size-9 items-start justify-end p-1 outline-none [-webkit-tap-highlight-color:transparent] focus-visible:[&>span]:ring-2 focus-visible:[&>span]:ring-ring"
            data-testid="attachment-remove"
            onClick={() => onRemove(idx)}
            type="button"
          >
            <span className="grid size-6 place-items-center rounded-full bg-scrim text-foreground transition-opacity duration-[var(--dur-fast)] active:opacity-85">
              <XIcon className="size-3.5" aria-hidden />
            </span>
          </button>
        </div>
      ))}
      {pendingFiles.map((file) => (
        <div
          key={`pending-${file.id}`}
          data-testid="attachment-pending"
          role="status"
          aria-label={file.upload ? `Adding ${file.name}` : "Adding photo"}
          className="relative grid size-20 shrink-0 place-items-center rounded-md bg-surface-3"
        >
          <Spinner size={16} label={null} />
          <button
            type="button"
            aria-label={`Cancel ${file.name}`}
            data-testid="attachment-cancel"
            onClick={() => onCancelPending?.(file.id)}
            className="absolute right-0 top-0 flex size-9 items-start justify-end p-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="grid size-6 place-items-center rounded-full bg-scrim text-foreground">
              <XIcon className="size-3.5" aria-hidden />
            </span>
          </button>
        </div>
      ))}
      {nearLimit ? (
        <span className="shrink-0 pl-1 text-meta tabular-nums text-muted-foreground">
          {attached}/{max}
        </span>
      ) : null}
    </div>
  );
}
