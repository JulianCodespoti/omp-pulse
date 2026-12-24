import * as React from "react"

import { cn } from "@/lib/utils"

/** `Input` for more than one line: on the page, over a hairline, growing with its text. */
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "field-sizing-content block min-h-16 w-full resize-none rounded-none border-0 border-b border-hairline bg-transparent px-0 py-3 text-body text-foreground caret-primary outline-none transition-colors placeholder:text-tertiary focus-visible:border-foreground/40 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
