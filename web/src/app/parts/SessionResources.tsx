"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { showToast } from "@/app/Notices";
import type { PageLink } from "@/domain/page-link";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import { LazyMount } from "../ui/LazyMount";

// Static import would pull the reader/editor sheet into every eager chat chunk.
const FileViewer = lazy(async () => ({ default: (await import("@/app/tools/FileViewer")).FileViewer }));
// The same for the page preview a tapped localhost or HTML link opens.
const PagePreviewSheet = lazy(async () => ({ default: (await import("@/app/chat/PagePreviewSheet")).PagePreviewSheet }));
const ResourceContext = createContext<((uri: string) => void) | null>(null);
const PageContext = createContext<((page: PageLink) => void) | null>(null);

/**
 * Opens a page link (`domain/page-link.ts`) of this conversation in the page
 * preview, or null outside a transcript, where such a link stays as it was.
 */
export function usePageOpener(): ((page: PageLink) => void) | null {
  return useContext(PageContext);
}
// The conversation a transcript part belongs to: the daemon serves an image
// embedded by a computer path only for the transcript that embeds it.
const ResourceSessionContext = createContext<string | null>(null);

export function useResourceSession(): string | null {
  return useContext(ResourceSessionContext);
}

export function isSessionResource(uri: string): boolean {
  return /^(?:local|artifact):/i.test(uri);
}

/** The source is supplied by the transcript, never read from the active store. */
export function SessionResources({ sessionPath, children }: { sessionPath?: string | null; children: ReactNode }) {
  const [selection, setSelection] = useState<{ sessionPath: string; uri: string } | null>(null);
  const [open, setOpen] = useState(false);
  const activate = useCallback((uri: string) => {
    if (!sessionPath) {
      showToast("This conversation’s saved files are unavailable.", "warn");
      return;
    }
    setSelection({ sessionPath, uri });
    setOpen(true);
  }, [sessionPath]);
  const [page, setPage] = useState<PageLink | null>(null);
  const [pageOpen, setPageOpen] = useState(false);
  const openPage = useCallback((link: PageLink) => {
    setPage(link);
    setPageOpen(true);
  }, []);
  return <ResourceContext.Provider value={activate}>
    <PageContext.Provider value={openPage}>
      <ResourceSessionContext.Provider value={sessionPath ?? null}>{children}</ResourceSessionContext.Provider>
    </PageContext.Provider>
    {selection ? <LazyMount open={open} onClose={() => setOpen(false)}>
      <FileViewer open={open} onOpenChange={setOpen} path={selection.uri} sessionPath={selection.sessionPath} />
    </LazyMount> : null}
    {page ? <LazyMount open={pageOpen} onClose={() => setPageOpen(false)}>
      <PagePreviewSheet open={pageOpen} onOpenChange={setPageOpen} target={page} sessionPath={sessionPath ?? null} />
    </LazyMount> : null}
  </ResourceContext.Provider>;
}

/**
 * A link to a page on the computer: a button that opens the page preview,
 * never an anchor, since the address means nothing to the phone's browser.
 */
export function PageLinkButton({ page, children }: { page: PageLink; children: ReactNode }) {
  const openPage = useContext(PageContext);
  return <button
    type="button"
    className="inline break-all text-left underline decoration-primary/30 underline-offset-2"
    data-testid="page-link"
    onClick={() => openPage?.(page)}
    title={page.kind === "port" ? `Open ${page.label} from your computer` : `Open ${page.label} as a page`}
  >{children}</button>;
}

export function SessionResourceLink({ uri, children }: { uri: string; children: ReactNode }) {
  const activate = useContext(ResourceContext);
  const onClick = useMemo(() => () => {
    if (activate) activate(uri);
    else showToast("This conversation’s saved files are unavailable.", "warn");
  }, [activate, uri]);
  // No custom-scheme href can reach browser/system URL dispatch, including
  // modifier clicks, context menus, and a missing originating conversation.
  return <button type="button" className="inline break-all text-left underline decoration-primary/30 underline-offset-2" onClick={onClick} title={uri}>{children}</button>;
}
