/** The sheets Chat settings opens in its place: what fills the context window, and a preview of the page the agent is making. */
import { useState } from "react";

import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { LazyMount } from "../ui/LazyMount";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import type { useCompactAction } from "./compact-action";

// Dynamic on purpose: a static import would put the sheet in the chat's first load (scripts/deploy/verify-perf.mjs).
const LazyPagePreviewSheet = lazy(async () => {
  const module = await import("./PagePreviewSheet");
  return { default: module.PagePreviewSheet };
});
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
  const [previewOpen, setPreviewOpen] = useState(false);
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
      <LazyMount open={previewOpen} onClose={() => setPreviewOpen(false)}>
        <LazyPagePreviewSheet open={previewOpen} onOpenChange={setPreviewOpen} />
      </LazyMount>
    </>
  );
  return { setContextSheetOpen, setPreviewOpen, sheets };
}
