/** What Chat settings opens in its place: what fills the context window, and the page that the agent is making. */
import { useState } from "react";

import type { PageLink } from "../../domain/page-link";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { LazyPageStudio } from "../parts/SessionResources";
import { LazyMount } from "../ui/LazyMount";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import type { useCompactAction } from "./compact-action";

// Dynamic on purpose: a static import would put the sheet in the chat's first load (scripts/deploy/verify-perf.mjs).
const LazyContextBreakdownSheet = lazy(async () => {
  const module = await import("./ContextBreakdownSheet");
  return { default: module.ContextBreakdownSheet };
});

export function useSettingsSheets(
  controller: OmpSessionController,
  sessionPath: string | null,
  { open: openCompact, run: runCompaction }: ReturnType<typeof useCompactAction>,
  busy: boolean,
  contextWindow: number | undefined,
  handleJump: (entryId: string) => void,
) {
  // The page stays while it slides out.
  const [preview, setPreview] = useState<{ open: boolean; page: PageLink | null }>({ open: false, page: null });
  const [contextSheetOpen, setContextSheetOpen] = useState(false);
  const sheets = (
    <>
      <LazyMount open={contextSheetOpen} onClose={() => setContextSheetOpen(false)}>
        <LazyContextBreakdownSheet
          open={contextSheetOpen}
          onOpenChange={setContextSheetOpen}
          sessionPath={sessionPath}
          contextWindow={contextWindow}
          busy={busy}
          onCompact={() => openCompact()}
          onShake={() => void runCompaction({ style: "shake", shake: "elide" }, () => undefined)}
          onCleared={() => void controller.reloadHistory("changed")}
          onJumpToEntry={handleJump}
        />
      </LazyMount>
      <LazyMount open={preview.open} onClose={() => setPreview({ ...preview, open: false })}>
        <LazyPageStudio open={preview.open} onOpenChange={(open) => setPreview({ ...preview, open })} target={preview.page} sessionPath={sessionPath} />
      </LazyMount>
    </>
  );
  return { setContextSheetOpen, openPreview: (page: PageLink | null) => setPreview({ open: true, page }), sheets };
}
