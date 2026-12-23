/** The Down button, the quote button and the session settings, which give way to each other. */
import { useContext, useImperativeHandle, useState, type ComponentProps, type Ref } from "react";

import { LazyMount } from "../ui/LazyMount";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import { Opening } from "./ChatOpening";
import { HiddenUnderPanels } from "./HiddenUnderPanels";
import { QuoteSelection } from "./QuoteSelection";
import { ThumbNav } from "./ThumbNav";

// Dynamic on purpose: a static import would put the sheet in the chat's first load (scripts/deploy/verify-perf.mjs).
export const LazySessionSettingsSheet = lazy(async () => {
  const module = await import("../tools/SessionSettingsSheet");
  return { default: module.SessionSettingsSheet };
});

export type ShowSettings = (page?: "spending") => void;

// Only Down and the settings sheet care whether the latter is up. Keep
// opening/closing state here rather than rendering the whole transcript on
// both edges of a sheet transition. The Conversation key retires this handle.
export function SessionControls({ show, navigation, settings }: {
  show: Ref<ShowSettings>;
  navigation: ComponentProps<typeof ThumbNav>;
  settings: Omit<ComponentProps<typeof LazySessionSettingsSheet>, "open" | "onOpenChange" | "initialPage">;
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<"spending">();
  const { revealed } = useContext(Opening);
  useImperativeHandle(show, () => (initialPage) => {
    setPage(initialPage);
    setOpen(true);
  }, []);
  return (
    <>
      <ThumbNav {...navigation} hidden={!revealed || navigation.hidden || open} />
      {revealed && !navigation.hidden && !open ? <HiddenUnderPanels><QuoteSelection /></HiddenUnderPanels> : null}
      <LazyMount open={open} onClose={() => setOpen(false)}>
        <LazySessionSettingsSheet {...settings} open={open} initialPage={page} onOpenChange={setOpen} />
      </LazyMount>
    </>
  );
}
