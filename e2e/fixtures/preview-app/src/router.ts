import { useSyncExternalStore } from "react";

const changed = new EventTarget();

export function navigate(to: string): void {
  history.pushState(null, "", to);
  changed.dispatchEvent(new Event("change"));
}

const subscribe = (listener: () => void) => {
  changed.addEventListener("change", listener);
  window.addEventListener("popstate", listener);
  return () => {
    changed.removeEventListener("change", listener);
    window.removeEventListener("popstate", listener);
  };
};

/** The smallest client router there is: the History API, as every one of them uses it. */
export const usePath = () => useSyncExternalStore(subscribe, () => location.pathname);
