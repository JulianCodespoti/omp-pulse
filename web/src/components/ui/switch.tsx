"use client"

import { Switch as SwitchPrimitive } from "@base-ui/react/switch"

import { cn } from "@/lib/utils"
import { haptic } from "@/platform/haptic"

/**
 * Sleek modern pill switch: 38×21px track with a uniform 17px thumb (2px inset).
 * Fixed px dimensions keep the control crisp at any user text scale while the
 * `after:` pseudo-element expands the hit area to a full 43px touch target.
 */
function Switch({
  className,
  onCheckedChange,
  ...props
}: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      onCheckedChange={(checked, eventDetails) => {
        haptic("selection")
        onCheckedChange?.(checked, eventDetails)
      }}
      className={cn(
        "peer group/switch relative inline-flex h-[21px] w-[38px] shrink-0 cursor-pointer items-center rounded-full border-0 transition-[background-color,box-shadow] duration-[var(--dur-control)] ease-[var(--ease-control)] outline-none group-has-[:focus-visible]/field-label:ring-0 after:absolute after:-inset-x-1.5 after:-inset-y-[11px] focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:ring-3 aria-invalid:ring-danger/20 dark:aria-invalid:ring-danger/40 data-checked:bg-[var(--switch-on)] data-unchecked:bg-surface-3 data-disabled:cursor-not-allowed data-disabled:opacity-45",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        // 17px uniform thumb inside a 38×21px track:
        // 2px inset on the left (off) sliding 17px to 2px inset on the right (on).
        className="pointer-events-none block size-[17px] shrink-0 rounded-full shadow-[0_1px_2px_oklch(0_0_0/0.35)] transition-[transform,background-color] duration-[var(--dur-control)] ease-[var(--ease-position)] ms-[2px] data-unchecked:bg-foreground/85 data-checked:translate-x-[17px] data-checked:bg-[var(--switch-thumb-on)] motion-reduce:transition-none"
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
