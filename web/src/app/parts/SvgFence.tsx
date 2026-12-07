import { useState, type ReactNode } from "react";

import { SvgPreview } from "@/app/parts/SvgPreview";
import { Segmented } from "@/app/ui/Segmented";
import { Notice } from "@/app/ui/Notice";

type View = "preview" | "source";
const OPTIONS = [
  { value: "preview", label: "Preview" },
  { value: "source", label: "Source" },
] as const;

/** Whether a fence's info string names SVG. */
export function isSvgFence(language: string): boolean {
  return language.toLowerCase() === "svg";
}

/**
 * A closed ```svg fence in a reply: the picture first, the source one tap
 * away. `children` is the ordinary code block for the same text (plain or
 * highlighted), so Source keeps its Copy action. An SVG that cannot be drawn
 * shows why, then that code block.
 */
export function SvgFence({ code, children }: { code: string; children: ReactNode }) {
  const [view, setView] = useState<View>("preview");
  return (
    <div data-testid="svg-fence" className="not-prose my-4 flex flex-col gap-2">
      <Segmented
        size="compact"
        aria-label="SVG view"
        options={OPTIONS}
        value={view}
        onChange={setView}
        className="w-48 self-start"
        testId="svg-fence-toggle"
      />
      {view === "preview" ? (
        <SvgPreview
          source={code}
          alt="SVG preview"
          testId="svg-fence-preview"
          fallback={(message) => (
            <>
              <Notice tone="warning" testId="svg-fence-unavailable">{message}</Notice>
              {children}
            </>
          )}
        />
      ) : children}
    </div>
  );
}
