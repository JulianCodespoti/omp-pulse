import type { JSX, ReactNode } from "react";

/**
 * The name of a control that is not a `Row` (swatches, a slider, a field), with
 * its icon and its text where a `Row` in the same card has them.
 */
export function RowLabel({ icon, children }: { icon: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-3.5 text-row text-foreground">
      <span aria-hidden className="flex size-[22px] shrink-0 items-center justify-center [&_svg]:size-[21px] [&_svg]:stroke-[1.75]">
        {icon}
      </span>
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}
