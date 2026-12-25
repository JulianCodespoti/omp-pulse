import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type { JSX, MouseEvent, ReactNode } from "react";

import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

type RowOwnProps = {
  /** 22px slot; an icon, a logo or a status glyph. */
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
  /** The row opens a page or a sheet of its own: an arrow to the right. */
  chevron?: boolean;
  /** The row opens what is below it: an arrow that turns. */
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
 * The one list row, after ChatGPT's settings: an icon, a 16px name, what it
 * stands at, and an arrow where it opens a page. 52px tall, and a fill on
 * press rather than a scale (scaling a full-width row reads as the page
 * wobbling). With `onClick` the whole row is the button; otherwise it is
 * static and `trailing` carries its own control.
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
  chevron,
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
            "flex size-[22px] shrink-0 items-center justify-center self-center [&_svg:not([class*='size-'])]:size-[21px] [&_svg]:stroke-[1.75]",
            destructive ? "text-danger" : "text-foreground",
          )}
        >
          {leading}
        </span>
      ) : null}
      <span
        data-slot="row-body"
        className={cn(
          "mr-4 flex min-h-[52px] min-w-0 flex-1 items-center gap-3 self-stretch border-hairline py-2.5",
        )}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn(
              "line-clamp-2 min-w-0 break-words text-row [overflow-wrap:anywhere]",
              destructive ? "text-danger" : "text-foreground",
            )}
          >
            {title}
          </span>
          {subtitle ? (
            <span className="line-clamp-2 min-w-0 break-words text-note text-tertiary [overflow-wrap:anywhere]">
              {subtitle}
            </span>
          ) : null}
        </span>
        {trailing !== undefined && trailing !== null && trailing !== false ? (
          <span
            data-slot="row-trailing"
            className="flex min-w-0 max-w-[60%] shrink-0 items-center justify-end gap-1.5 text-right text-row tabular-nums text-tertiary"
          >
            {trailing}
          </span>
        ) : null}
        {chevron ? <ChevronRightIcon aria-hidden className="-mr-1 size-[18px] shrink-0 text-tertiary" strokeWidth={1.75} /> : null}
        {expanded !== undefined ? (
          <ChevronDownIcon
            aria-hidden
            className={cn("size-[18px] shrink-0 text-tertiary transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none", expanded && "rotate-180")}
          />
        ) : null}
      </span>
    </>
  );
  const cls = cn(
    "relative flex w-full min-w-0 items-center gap-3.5 pl-4 text-left outline-none [-webkit-tap-highlight-color:transparent]",
    selected && "bg-foreground/10",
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
          "pressable focus-visible:bg-foreground/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none",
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
        <span aria-hidden data-slot="row-rule" className={cn("pointer-events-none absolute bottom-0 right-4 border-hairline", leading ? "left-[52px]" : "left-4")} />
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
 * A run of rows on a rounded card, its title above and a note below, after
 * ChatGPT's settings; a card of one row is a pill. `plain` is for a list that
 * is the content itself (files, agents, projects): the rows lie on the page,
 * reach both edges when pressed, and have no rules between them.
 */
export function RowGroup({
  title,
  footer,
  plain = false,
  headingId,
  children,
  className,
  testId,
  ...rest
}: {
  title?: ReactNode;
  /** A consequence, a scope or a way out. Not a description of the rows above it. */
  footer?: ReactNode;
  plain?: boolean;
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
        "flex min-w-0 flex-col [content-visibility:auto] [contain-intrinsic-size:auto_240px]",
        plain && "-mx-4",
        className,
      )}
      {...rest}
    >
      {title ? (
        <h2 id={headingId} className="px-4 pb-2 text-ui font-medium text-muted-foreground">
          {title}
        </h2>
      ) : null}
      <div
        data-slot="row-group-list"
        data-testid={testId}
        className={cn(
          "flex min-w-0 flex-col",
          !plain && "overflow-hidden rounded-xl bg-card [&>[data-slot=row]:not(:last-child)>[data-slot=row-body]]:border-b [&>[data-slot=row]:not(:last-child)>[data-slot=row-rule]]:border-b [&>:not([data-slot=row]):not(:last-child)]:border-b [&>:not([data-slot=row]):not(:last-child)]:border-hairline",
        )}
      >
        {children}
      </div>
      {footer ? <div className="px-4 pt-2 text-note text-tertiary">{footer}</div> : null}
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
        <span className="min-w-0 text-row text-foreground">{label}</span>
        {trailing ? <span className="shrink-0 text-row text-tertiary">{trailing}</span> : null}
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
  /** "tile": the 36px picture of a list of agents. */
  leading?: boolean | "tile";
  subtitle?: boolean;
}): JSX.Element {
  return (
    // data-loading: what "not loaded yet" means to scripts/measure-ttc.mjs.
    <div data-slot="row" data-loading="" aria-hidden className="flex w-full items-center gap-3.5 pl-4">
      {leading ? (
        <span className={cn("shrink-0 bg-foreground/10", leading === "tile" ? "size-9 rounded-lg" : "size-[22px] rounded-full")} />
      ) : null}
      <span
        data-slot="row-body"
        className={cn(
          "mr-4 flex min-h-[52px] min-w-0 flex-1 flex-col justify-center gap-1.5 border-hairline py-2.5",
        )}
      >
        <span className="h-3.5 w-2/5 rounded-full bg-foreground/10" />
        {subtitle ? <span className="h-3 w-3/5 rounded-full bg-foreground/10" /> : null}
      </span>
    </div>
  );
}
