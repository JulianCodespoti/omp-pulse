import { createElement, lazy, useState } from "react";
import type { ComponentProps, ComponentType, FunctionComponent } from "react";

export class LazyModuleError extends Error {
  constructor(cause: unknown) {
    super("Could not load this view", { cause });
    this.name = "LazyModuleError";
  }
}

/** Keep successful preloads; failed module downloads need draft-safe document recovery. */
export function retryableLazy<View extends ComponentType<any>>(
  load: () => Promise<{ default: View }>,
): FunctionComponent<ComponentProps<View>> & { preload: () => Promise<{ default: View }> } {
  let pending: Promise<{ default: View }> | undefined;
  let loaded: View | undefined;
  const preload = () => {
    if (!pending) {
      pending = load().then((module) => {
        loaded = module.default;
        return module;
      }).catch((error: unknown) => {
        pending = undefined;
        // Idle preload failures may be retried before React.lazy first renders.
        // Once mounted, keep its rejection stable so Suspense can deliver it
        // to the error boundary instead of starting another lazy attempt.
        throw new LazyModuleError(error);
      });
    }
    return pending;
  };
  const current = lazy(preload);
  return Object.assign(function RetryableLazy(props: ComponentProps<View>) {
    // A preloaded chunk renders directly. Through React.lazy it still
    // suspends once (React cannot read a settled native promise
    // synchronously), and a tap is a sync update, so the fallback showed and
    // React's ~300ms fallback throttle held the ready screen back: every
    // preloaded Settings page took ~310ms to open (scripts/measure-ttc.mjs).
    // Chosen once per mount, so a mounted view never swaps component type.
    const [view] = useState(() => loaded ?? current);
    return createElement(view as ComponentType<ComponentProps<View>>, props);
  }, { preload });
}
