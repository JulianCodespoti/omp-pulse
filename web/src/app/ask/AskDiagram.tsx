import { useEffect, useState, type JSX } from "react";

import { SvgPreview } from "../parts/SvgPreview";
import { AskCode } from "./AskCode";

/** The page's own font: a picture loads nothing, so the web font it asks for never comes. */
const WEB_FONT_RE = /@import\s+url\([^)]*\)\s*;/g;

/**
 * A `mermaid` diagram, drawn on the phone. The renderer is the one omp's
 * terminal dialog uses, so the two know the same diagrams. It is a large
 * download that few questions need, so it is loaded for the first one. One it
 * cannot draw is shown as it was written, never left out.
 */
export function AskDiagram({ source }: { source: string }): JSX.Element {
  const [drawn, setDrawn] = useState<{ source: string; svg: string | null } | null>(null);
  useEffect(() => {
    let isGone = false;
    void import("beautiful-mermaid")
      .then(({ renderMermaidSVG }) => renderMermaidSVG(source, { bg: "#ffffff", fg: "#1c1c22" }).replace(WEB_FONT_RE, ""))
      .catch(() => null)
      .then((svg) => { if (!isGone) setDrawn({ source, svg }); });
    return () => { isGone = true; };
  }, [source]);
  const svg = drawn?.source === source ? drawn.svg : undefined;
  if (svg === null) return <AskCode text={source} />;
  return (
    <figure className="space-y-1" data-testid="ask-diagram">
      {svg === undefined
        ? <div aria-busy="true" aria-label="Drawing the diagram" className="min-h-32 rounded-lg bg-surface-2" />
        : <SvgPreview source={svg} alt="Diagram" testId="ask-svg" fallback={() => <AskCode text={source} />} />}
      <details className="text-meta text-muted-foreground">
        <summary className="cursor-pointer py-2">Diagram as text</summary>
        <AskCode text={source} />
      </details>
    </figure>
  );
}
