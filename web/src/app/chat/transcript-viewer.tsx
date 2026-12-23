/** The file viewer for a path that was tapped in the transcript. */
import { useCallback, useState } from "react";

import { LazyMount } from "../ui/LazyMount";
import { retryableLazy as lazy } from "../ui/retryable-lazy";

// Dynamic on purpose: a static import would put the sheet in the chat's first load (scripts/deploy/verify-perf.mjs).
const LazyFileViewer = lazy(async () => {
  const module = await import("../tools/FileViewer");
  return { default: module.FileViewer };
});

export function useTranscriptViewer(sessionPath: string | null) {
  // Transcript path taps open here, not in FilesSheet: chips render inside
  // message rows, far from the Files menu, and deserve the same viewer.
  const [transcriptViewerPath, setTranscriptViewerPath] = useState<
    string | null
  >(null);
  const [transcriptViewerOpen, setTranscriptViewerOpen] = useState(false);
  const handleOpenTranscriptPath = useCallback((raw: string) => {
    // Transcript prose appends :line / :line:col (docs/foo.md:42). The daemon
    // resolves the file part under the session cwd; the viewer shows the file.
    const file = raw.replace(/:\d+(?::\d+)?$/, "");
    setTranscriptViewerPath(file.length > 0 ? file : raw);
    setTranscriptViewerOpen(true);
  }, []);
  const sheet = (
    <LazyMount open={transcriptViewerOpen} onClose={() => setTranscriptViewerOpen(false)}>
      <LazyFileViewer
        open={transcriptViewerOpen}
        onOpenChange={setTranscriptViewerOpen}
        path={transcriptViewerPath}
        sessionPath={sessionPath}
      />
    </LazyMount>
  );
  return { viewing: transcriptViewerOpen, openPath: handleOpenTranscriptPath, sheet };
}
