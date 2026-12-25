import type { JSX } from "react";

import { cn } from "@/lib/utils";

/** Lines of a diff keep their colours; anything else is plain. */
export function AskCode({ text, lang }: { text: string; lang?: string }): JSX.Element {
  const isDiff = lang === "diff" || lang === "patch" || (/^[+-]/m.test(text) && /^(?:@@ |diff --git |--- |\+\+\+ )/m.test(text));
  return (
    <pre data-testid="ask-code" className="-mx-4 overflow-x-auto bg-surface-2 px-4 py-3 font-mono text-code text-foreground touch-pan-x touch-pan-y">
      {isDiff ? text.split("\n").map((line, index) => (
        <span key={index} className={cn("block", line.startsWith("+") ? "text-success" : line.startsWith("-") ? "text-danger" : "text-muted-foreground")}>{line || " "}</span>
      )) : text}
    </pre>
  );
}
