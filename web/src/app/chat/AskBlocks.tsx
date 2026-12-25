import { ImageOffIcon } from "lucide-react";
import type { JSX } from "react";

import type { ExtensionAskSvgBlock } from "../../runtime/extension-dialogs";
import { SvgPreview } from "../parts/SvgPreview";

/**
 * The pictures an `ask` question carries. Each is drawn only by the shared
 * inert `<img>` preview, never as markup. Its label is literal text: the
 * caption, the image's alt, and what stands in when the picture cannot be
 * drawn. Nothing here is tappable, so nothing can answer the question.
 */
export function AskBlocks({ blocks }: { blocks: readonly ExtensionAskSvgBlock[] | undefined }): JSX.Element | null {
  if (!blocks?.length) return null;
  return (
    <div className="space-y-3" data-testid="ask-blocks">
      {blocks.map((block, index) => (
        <figure key={index} className="m-0 space-y-1" data-testid="ask-block">
          <SvgPreview
            source={block.svg}
            alt={block.label || "Picture for this question"}
            testId="ask-svg"
            fallback={(message) => (
              <p className="flex items-center gap-3 rounded-xl bg-card px-4 py-3 text-note text-tertiary" data-testid="ask-svg-unavailable">
                <ImageOffIcon aria-hidden className="size-[22px] shrink-0" strokeWidth={1.75} />
                <span className="min-w-0">{message}</span>
              </p>
            )}
          />
          {block.label ? (
            <figcaption className="text-meta text-tertiary break-words [overflow-wrap:anywhere]" data-testid="ask-block-label">
              {block.label}
            </figcaption>
          ) : null}
        </figure>
      ))}
    </div>
  );
}
