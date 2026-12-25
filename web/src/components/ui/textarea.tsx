import * as React from "react"

import { cn } from "@/lib/utils"

/** `Input` for more than one line: a filled card that grows with its text. */
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "field-sizing-content block min-h-24 w-full resize-none rounded-xl border border-transparent bg-card px-4 py-3 text-body text-foreground caret-primary outline-none transition-colors placeholder:text-tertiary focus-visible:border-foreground/25 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
