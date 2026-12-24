import { ChevronDownIcon } from "lucide-react";
import type { JSX, MouseEvent, ReactNode } from "react";

import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

type RowOwnProps = {
  /** 20px slot; an icon, a logo or a status glyph. */
  leading?: ReactNode;
  title: ReactNode;
  /** A fact the title cannot carry: whose it is, where, since when. Never what the row does. */
  subtitle?: ReactNode;
  /** Value text or a control (switch, select, button). */
  trailing?: ReactNode;
  /**
   * Controls of their own at the end of a row that `onClick` opens: a button cannot hold them.
   * A row that has them only at times passes null in between, and so stays the same element.
   */
  actions?: ReactNode;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  /** The row opens what is below it. The only row that carries an arrow. */
  expanded?: boolean;
  /** Danger-tinted title and leading icon, for an action that destroys. */
  destructive?: boolean;
  selected?: boolean;
  disabled?: boolean;
  className?: string;
  testId?: string;
};

// Everything else an element accepts (aria-*, data-*, pointer handlers for
// long-press rows) passes through to the row element.
type PassThrough = Omit<JSX.IntrinsicElements["button"], keyof RowOwnProps | "children" | "type">;
export type RowProps = RowOwnProps & PassThrough;

/**
 * The one list row. A row is text on the canvas, never a box: 16px inset,
 * 12px gap, 48px tall, and a surface fill on press rather than a scale
 * (scaling a full-width row reads as the page wobbling).
 * With `onClick` the whole row is the button; otherwise it is static and
 * `trailing` carries its own control. A row that opens another page says so by
 * being a row: an arrow on every line of every list was ink that told nobody
 * anything (docs/contributing/design.md).
 *
 * The divider lives on the text column (`data-slot=row-body`), so inside a
 * RowGroup hairlines start where the title starts, past the leading icon.
 */
export function Row({
  leading,
  title,
  subtitle,
  trailing,
  actions,
  onClick,
  expanded,
  destructive,
  selected,
  disabled,
  className,
  testId,
  ...rest
}: RowProps): JSX.Element {
  const body = (
    <>
      {/* No leading, no slot: an empty 20px gutter pushed every title 32px
          off the 16px line the headers sit on. On rows with a subtitle the
          glyph sits level with the title's first line, not the row's centre. */}
      {leading !== undefined && leading !== null && leading !== false ? (
        <span
          data-slot="row-leading"
          className={cn(
            "flex size-5 shrink-0 items-center justify-center [&_svg:not([class*='size-'])]:size-5 [&_svg]:stroke-[1.75]",
            subtitle ? "mt-3 self-start" : "self-center",
            destructive ? "text-danger" : "text-muted-foreground",
          )}
        >
          {leading}
        </span>
      ) : null}
      <span
        data-slot="row-body"
        className={cn(
          "flex min-h-12 min-w-0 flex-1 items-center gap-3 self-stretch border-hairline py-2.5 pr-4",
          subtitle && "py-3",
        )}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn(
              "line-clamp-2 min-w-0 break-words text-ui [overflow-wrap:anywhere]",
              destructive ? "text-danger" : "text-foreground",
            )}
          >
            {title}
          </span>
          {subtitle ? (
            <span className="line-clamp-2 min-w-0 break-words text-meta text-tertiary [overflow-wrap:anywhere]">
              {subtitle}
            </span>
          ) : null}
        </span>
        {trailing !== undefined && trailing !== null && trailing !== false ? (
          <span
            data-slot="row-trailing"
            className="flex min-w-0 max-w-[60%] shrink-0 items-center justify-end gap-1 text-right text-ui tabular-nums text-tertiary"
          >
            {trailing}
          </span>
        ) : null}
        {expanded !== undefined ? (
          <ChevronDownIcon
            aria-hidden
            className={cn("size-4 shrink-0 text-tertiary transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none", expanded && "rotate-180")}
          />
        ) : null}
      </span>
    </>
  );
  const cls = cn(
    "relative flex w-full min-w-0 items-center gap-3 pl-4 text-left outline-none [-webkit-tap-highlight-color:transparent]",
    selected && "bg-surface-3",
    disabled && "opacity-50",
    className,
  );
  if (onClick) {
    const apart = actions !== undefined;
    const button = (
      <button
        type="button"
        data-slot={apart ? "row-button" : "row"}
        data-testid={apart ? undefined : testId}
        aria-current={selected ? "true" : undefined}
        aria-expanded={expanded}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          cls,
          "pressable focus-visible:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none",
          apart && "flex-1",
        )}
        {...rest}
      >
        {body}
      </button>
    );
    if (!apart) return button;
    return (
      <div data-slot="row" data-testid={testId} className="relative flex w-full min-w-0 items-center">
        {button}
        {actions ? <div className="flex shrink-0 items-center gap-3 pr-4">{actions}</div> : null}
        <span aria-hidden data-slot="row-rule" className={cn("pointer-events-none absolute bottom-0 right-0 border-hairline", leading ? "left-12" : "left-4")} />
      </div>
    );
  }
  return (
    <div
      data-slot="row"
      data-testid={testId}
      aria-disabled={disabled || undefined}
      className={cls}
      {...(rest as JSX.IntrinsicElements["div"])}
    >
      {body}
    </div>
  );
}

/**
 * A run of rows, with a title where one is needed to tell it from its
 * neighbours. It bleeds out of the 16px content gutter it sits in (sheet body,
 * screen content), so the press fill reaches both edges while titles and row
 * text stay on the gutter line. Hairlines separate rows only: nothing is drawn
 * around a group, on a page or in a sheet. A child that is not a Row gets a
 * full-width hairline instead.
 */
export function RowGroup({
  title,
  footer,
  headingId,
  children,
  className,
  testId,
  ...rest
}: {
  title?: ReactNode;
  /** A consequence or a way out. Not a description of the rows above it. */
  footer?: ReactNode;
  headingId?: string;
  children: ReactNode;
  className?: string;
  testId?: string;
} & Omit<JSX.IntrinsicElements["section"], "title" | "children">): JSX.Element {
  return (
    <section
      data-slot="row-group"
      // A group that scrolls out of its container skips style, layout and
      // paint entirely (content-visibility), which is what makes a 40-row
      // sheet or a long Settings page cost only its visible part to mount.
      // `auto` in contain-intrinsic-size remembers the real height after the
      // first layout, so the scrollbar is right once a group has been seen.
      className={cn(
        "-mx-4 flex min-w-0 flex-col [content-visibility:auto] [contain-intrinsic-size:auto_240px]",
        className,
      )}
      {...rest}
    >
      {title ? (
        <h2 id={headingId} className="px-4 pb-1 text-meta font-medium text-muted-foreground">
          {title}
        </h2>
      ) : null}
      <div
        data-slot="row-group-list"
        data-testid={testId}
        className="flex min-w-0 flex-col [&>[data-slot=row]:not(:last-child)>[data-slot=row-body]]:border-b [&>[data-slot=row]:not(:last-child)>[data-slot=row-rule]]:border-b [&>:not([data-slot=row]):not(:last-child)]:border-b [&>:not([data-slot=row])]:border-hairline"
      >
        {children}
      </div>
      {footer ? <div className="px-4 pt-2 text-meta text-tertiary">{footer}</div> : null}
    </section>
  );
}

/**
 * A row with a trailing pill switch. Standardises label association, spacing,
 * and disabled styling so every toggle across Settings and sheets looks identical.
 */
export function SwitchRow({
  id,
  leading,
  title,
  subtitle,
  checked,
  disabled,
  ariaLabel,
  testId,
  switchTestId,
  onCheckedChange,
  className,
  ...rest
}: {
  id?: string;
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
  switchTestId?: string;
  onCheckedChange: (checked: boolean) => void;
  className?: string;
} & Record<`data-${string}`, string | number | boolean | undefined>): JSX.Element {
  const labelText = ariaLabel ?? (typeof title === "string" ? title : undefined);
  return (
    <Row
      leading={leading}
      title={id ? <label htmlFor={id}>{title}</label> : title}
      subtitle={subtitle}
      disabled={disabled}
      testId={testId}
      className={className}
      {...rest}
      trailing={
        <Switch
          id={id}
          checked={checked}
          disabled={disabled}
          aria-label={id ? undefined : labelText}
          data-testid={switchTestId}
          onCheckedChange={onCheckedChange}
        />
      }
    />
  );
}

/**
 * A labelled control block inside a RowGroup (e.g. a Segmented control or
 * picker) with the row's own padding.
 */
export function FieldRow({
  label,
  trailing,
  children,
  className,
  testId,
}: {
  label: ReactNode;
  trailing?: ReactNode;
  children?: ReactNode;
  className?: string;
  testId?: string;
}): JSX.Element {
  return (
    <div data-testid={testId} className={cn("flex min-w-0 flex-col gap-2 px-4 py-3", className)}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 text-ui text-foreground">{label}</span>
        {trailing ? <span className="shrink-0 text-ui text-tertiary">{trailing}</span> : null}
      </div>
      {children}
    </div>
  );
}

/** Placeholder for a row whose data is loading. Static: no pulse. */
export function RowSkeleton({
  leading = false,
  subtitle = false,
}: {
  leading?: boolean;
  subtitle?: boolean;
}): JSX.Element {
  return (
    // data-loading: what "not loaded yet" means to scripts/measure-ttc.mjs.
    <div data-slot="row" data-loading="" aria-hidden className="flex w-full items-center gap-3 pl-4">
      {leading ? (
        <span className="size-5 shrink-0 rounded-full bg-surface-2" />
      ) : null}
      <span
        data-slot="row-body"
        className={cn(
          "flex min-w-0 flex-1 flex-col justify-center gap-1.5 border-hairline py-2.5 pr-4",
          subtitle ? "min-h-14" : "min-h-12",
        )}
      >
        <span className="h-3.5 w-2/5 rounded-sm bg-surface-2" />
        {subtitle ? <span className="h-3 w-3/5 rounded-sm bg-surface-2" /> : null}
      </span>
    </div>
  );
}
