import { AppWindowIcon } from "lucide-react";
import { useEffect, type JSX } from "react";

import { LazyPageStudio } from "@/app/parts/SessionResources";
import type { PageLink } from "@/domain/page-link";
import type { OmpStoreApi } from "@/runtime/omp-store";
import { useChatPreviews } from "./use-preview-servers";

/** A quiet row under the header while a dev server of this chat runs: the page is one tap away, and nobody types a port. */
export function PreviewChip({ store, session, onOpen }: { store: OmpStoreApi; session: string | null; onOpen: (page: PageLink) => void }): JSX.Element | null {
  const [server] = useChatPreviews(store, session);
  const offered = server !== undefined;
  // The screen is there before the tap, so that the tap only waits for the page.
  useEffect(() => {
    if (offered) void LazyPageStudio.preload().catch(() => undefined);
  }, [offered]);
  if (!server) return null;
  const address = `localhost:${server.port}`;
  return (
    <button
      type="button"
      onClick={() => onOpen({ kind: "port", port: server.port, path: "/", label: address })}
      data-testid="preview-chip"
      aria-label={`Live preview of ${server.title ?? address}`}
      className="pressable flex min-h-11 min-w-0 shrink items-center gap-2 rounded-lg px-2 text-meta text-muted-foreground hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <AppWindowIcon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
      <span className="shrink-0">Live</span>
      <span className="min-w-0 truncate tabular-nums text-tertiary">{server.title ?? address}</span>
    </button>
  );
}
