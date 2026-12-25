import type { JSX, ReactNode } from "react";

import { Notice } from "./Notice";
import type { RecoveryAction } from "./error-recovery";

/**
 * A failure shown where the person is looking (a failed search, a directory
 * that will not list, a dictation that heard nothing): the danger `Notice`,
 * with "Retry" as the way out unless there is a better one. Transient errors
 * that belong to no place use `showToast(message, "error")` instead.
 */
export function ErrorNotice({
  message,
  onRetry,
  action,
  ...rest
}: {
  message: string;
  onRetry?: () => void;
  action?: RecoveryAction;
  details?: ReactNode;
  onDismiss?: () => void;
  className?: string;
  testId?: string;
}): JSX.Element {
  return (
    <Notice tone="danger" action={action ?? (onRetry ? { label: "Retry", onClick: onRetry } : undefined)} {...rest}>
      {message}
    </Notice>
  );
}
