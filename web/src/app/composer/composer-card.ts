/**
 * Shared composer pill surface for ChatScreen (Composer) and Home
 * (NewSessionScreen): one rounded frosted-glass pill (ChatGPT 1.2026.328
 * ControlMaterial) with opaque fallback under prefers-reduced-transparency.
 */
export const COMPOSER_CARD_CLASS =
  "@container flex min-w-0 flex-col rounded-[calc(28px*var(--radius-scale,1))] glass-composer";

/** What rises from the composer while you type: files, models and commands share one surface. */
export const COMPOSER_POPOVER_CLASS =
  "mb-2 origin-bottom overflow-hidden rounded-xl bg-surface-2 shadow-[var(--shadow-float)] motion-safe:animate-[slide-up_var(--dur-base)_var(--ease-spring)] motion-reduce:animate-none";
