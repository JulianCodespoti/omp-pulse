import { useEffect, useMemo, useState, type ReactNode } from "react";

import { CommentPill } from "@/app/comments/CommentPill";
import { ImageViewer } from "@/app/parts/ImageViewer";
import { Notice } from "@/app/ui/Notice";
import type { CommentSubject } from "@/domain/result-comment";
import { cn } from "@/lib/utils";
import { prepareSvg, svgProblemMessage, type SvgProblem } from "./svg-source";

/**
 * A picture from SVG text, shown only as an `<img>` over a blob URL: the
 * browser runs no script in an image and loads nothing external from it, and
 * the text never becomes page markup. A source that is empty, oversized,
 * malformed, truncated or that the browser cannot draw shows `fallback`
 * instead (a notice by default); the caller decides whether the source text
 * follows. The blob URL lives exactly as long as the picture on screen.
 */
export function SvgPreview({
  source,
  alt,
  truncated = false,
  fallback,
  className,
  testId = "svg-preview",
  subject,
}: {
  source: string;
  alt: string;
  /** The text is only the start of the document: never previewed, whatever it parses as. */
  truncated?: boolean;
  fallback?: (message: string, problem: SvgProblem) => ReactNode;
  /** Sizing for the `<img>`; the default fits a phone column. */
  className?: string;
  testId?: string;
  /** The file this is, when it is one that can be commented on. */
  subject?: CommentSubject | null;
}) {
  const prepared = useMemo(
    () => (truncated ? { ok: false, problem: "malformed" } as const : prepareSvg(source)),
    [source, truncated],
  );
  const text = prepared.ok ? prepared.source : null;
  const [shown, setShown] = useState<{ text: string; url: string } | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const [commenting, setCommenting] = useState(false);
  // A source the browser could not draw holds no blob.
  const drawable = text !== null && broken !== text ? text : null;
  useEffect(() => {
    if (drawable === null) return;
    const url = URL.createObjectURL(new Blob([drawable], { type: "image/svg+xml" }));
    setShown({ text: drawable, url });
    return () => {
      URL.revokeObjectURL(url);
      setShown((current) => (current?.url === url ? null : current));
    };
  }, [drawable]);

  const problem: SvgProblem | null = prepared.ok ? (text !== null && broken === text ? "decode" : null) : prepared.problem;
  if (problem) {
    const message = svgProblemMessage(problem, truncated);
    return fallback
      ? <>{fallback(message, problem)}</>
      : <Notice tone="warning" testId={`${testId}-unavailable`}>{message}</Notice>;
  }
  const current = shown?.text === text ? shown : null;
  return (
    <div
      data-testid={testId}
      className={cn("not-prose relative overflow-hidden rounded-lg border border-hairline bg-white", !current && "min-h-24")}
    >
      {current ? (
        <img
          src={current.url}
          alt={alt}
          decoding="async"
          draggable={false}
          onError={() => setBroken(current.text)}
          className={cn("mx-auto block h-auto max-h-[min(60dvh,28rem)] w-auto max-w-full object-contain", className)}
        />
      ) : null}
      {current && subject ? (
        <>
          <CommentPill subject={subject} label="Comment" onClick={() => setCommenting(true)} />
          <ImageViewer src={current.url} alt={alt} mimeType="image/svg+xml" subject={subject} startCommenting open={commenting} onOpenChange={setCommenting} />
        </>
      ) : null}
    </div>
  );
}
