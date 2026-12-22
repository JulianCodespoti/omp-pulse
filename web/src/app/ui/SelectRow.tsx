import { ChevronDownIcon, ChevronsUpDownIcon } from "lucide-react";
import type { JSX, ReactNode } from "react";

import {
  DropdownMenu,
  DropdownMenuChoice,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { Row } from "./Row";

export interface ChoiceOption<T extends string = string> {
  value: T;
  label: string;
  subtitle?: string;
  disabled?: boolean;
}

/**
 * The shared menu-backed selector row. Replaces raw HTML `<select>` controls
 * across settings and sheets with the same floating DropdownMenu used by
 * ComposerPlusMenu and ModelPicker.
 */
export function ChoiceRow<T extends string>({
  leading,
  leadingSize,
  title,
  subtitle,
  value,
  options,
  placeholder = "Choose",
  disabled = false,
  testId,
  optionTestIdPrefix,
  align = "end",
  className,
  onChange,
  ...rest
}: {
  leading?: ReactNode;
  leadingSize?: "icon" | "tile" | "sm-tile";
  title: ReactNode;
  subtitle?: ReactNode;
  value: T | "" | null | undefined;
  options: readonly ChoiceOption<T>[];
  placeholder?: string;
  disabled?: boolean;
  testId?: string;
  optionTestIdPrefix?: string;
  align?: "start" | "center" | "end";
  className?: string;
  onChange: (value: T) => void;
} & Record<`data-${string}`, string | number | boolean | undefined>): JSX.Element {
  const current = options.find((option) => option.value === value);
  const display = current?.label ?? (value ? String(value) : placeholder);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <Row
            leading={leading}
            leadingSize={leadingSize}
            title={title}
            subtitle={subtitle}
            disabled={disabled}
            testId={testId}
            className={className}
            onClick={() => {}}
            {...rest}
            trailing={
              <span className="inline-flex min-w-0 items-center gap-1.5 text-meta text-muted-foreground">
                <span className="truncate" data-slot="choice-value" data-choice={current?.value}>{display}</span>
                <ChevronsUpDownIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" />
              </span>
            }
          />
        }
      />
      <DropdownMenuContent align={align} sideOffset={6} className="min-w-52">
        {options.map((option) => (
          <DropdownMenuChoice
            key={option.value}
            data-testid={optionTestIdPrefix ? `${optionTestIdPrefix}-${option.value}` : undefined}
            data-value={option.value}
            title={option.label}
            subtitle={option.subtitle}
            selected={option.value === value}
            disabled={disabled || option.disabled}
            onClick={() => {
              if (option.value !== value) onChange(option.value);
            }}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Compact pill dropdown trigger for toolbars and inline controls (such as log
 * tail length or diff line selection), matching ModelPicker's filter chips.
 */
export function ChoiceChip<T extends string>({
  value,
  options,
  placeholder = "Choose",
  ariaLabel,
  disabled = false,
  testId,
  optionTestIdPrefix,
  align = "start",
  className,
  onChange,
}: {
  value: T | "" | null | undefined;
  options: readonly ChoiceOption<T>[];
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  testId?: string;
  optionTestIdPrefix?: string;
  align?: "start" | "center" | "end";
  className?: string;
  onChange: (value: T) => void;
}): JSX.Element {
  const current = options.find((option) => option.value === value);
  const display = current?.label ?? (value ? String(value) : placeholder);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            data-testid={testId}
            aria-label={ariaLabel}
            disabled={disabled}
            className={cn(
              "press-bounce inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-full bg-surface-2/85 px-3 text-meta font-medium text-foreground ring-1 ring-inset ring-border-subtle outline-none transition-[background-color,color,transform] duration-[var(--dur-fast)] active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
              className,
            )}
          />
        }
      >
        <span className="min-w-0 truncate">{display}</span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} sideOffset={6} className="max-h-72 min-w-44">
        {options.map((option) => (
          <DropdownMenuChoice
            key={option.value}
            data-testid={optionTestIdPrefix ? `${optionTestIdPrefix}-${option.value}` : undefined}
            data-value={option.value}
            title={option.label}
            subtitle={option.subtitle}
            selected={option.value === value}
            disabled={disabled || option.disabled}
            onClick={() => {
              if (option.value !== value) onChange(option.value);
            }}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
