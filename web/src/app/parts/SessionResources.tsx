"use client";

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { showToast } from "@/app/Notices";
import { resolveInFolder, type PageLink } from "@/domain/page-link";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import { LazyMount } from "../ui/LazyMount";

// Static import would pull the reader/editor sheet into every eager chat chunk.
export const LazyFileViewer = lazy(async () => ({ default: (await import("@/app/tools/FileViewer")).FileViewer }));
// The same for the page preview a tapped localhost or HTML link opens.
export const LazyPagePreviewSheet = lazy(async () => ({ default: (await import("@/app/chat/PagePreviewSheet")).PagePreviewSheet }));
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

/**
 * The folder of the document being read ("" for the project folder itself), or
 * null in a conversation. A document's links and pictures are relative to it,
 * a conversation's to the project folder.
 */
export const DocumentFolder = createContext<string | null>(null);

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
  const folder = useContext(DocumentFolder);
  const activate = useCallback((uri: string) => {
    if (!sessionPath) {
      showToast("This conversation’s saved files are unavailable.", "warn");
      return;
    }
    setSelection({ sessionPath, uri: folder === null || isSessionResource(uri) ? uri : resolveInFolder(folder, uri) });
    setOpen(true);
  }, [sessionPath, folder]);
  const [page, setPage] = useState<PageLink | null>(null);
  const [pageOpen, setPageOpen] = useState(false);
  useLayoutEffect(() => {
    setPage(null);
    setPageOpen(false);
  }, [sessionPath]);
  const openPage = useCallback((link: PageLink) => {
    setPage(link.kind === "file" && folder !== null ? { ...link, path: resolveInFolder(folder, link.path) } : link);
    setPageOpen(true);
  }, [folder]);
  return <ResourceContext.Provider value={activate}>
    <PageContext.Provider value={openPage}>
      <ResourceSessionContext.Provider value={sessionPath ?? null}>{children}</ResourceSessionContext.Provider>
    </PageContext.Provider>
    {selection ? <LazyMount open={open} onClose={() => setOpen(false)}>
      <LazyFileViewer open={open} onOpenChange={setOpen} path={selection.uri} sessionPath={selection.sessionPath} />
    </LazyMount> : null}
    {page ? <LazyMount open={pageOpen} onClose={() => setPageOpen(false)}>
      <LazyPagePreviewSheet open={pageOpen} onOpenChange={setPageOpen} target={page} sessionPath={sessionPath ?? null} />
    </LazyMount> : null}
  </ResourceContext.Provider>;
}

// Keep links on the prose baseline. The same invisible padding as PathChip
// lets a thumb hit an inline preview without making every line 44px tall, or
// leaving a gap in the sentence after a short word.
const RESOURCE_LINK = "relative inline break-all text-left underline decoration-primary/30 underline-offset-2 after:absolute after:-inset-y-3 after:left-1/2 after:w-full after:min-w-11 after:-translate-x-1/2 after:content-['']";

/**
 * A link to a page on the computer: a button that opens the page preview,
 * never an anchor, since the address means nothing to the phone's browser.
 */
export function PageLinkButton({ page, children }: { page: PageLink; children: ReactNode }) {
  const openPage = useContext(PageContext);
  return <button
    type="button"
    className={RESOURCE_LINK}
    data-testid="page-link"
    onClick={() => openPage?.(page)}
    title={page.kind === "port" ? `Open ${page.label} from your computer` : `Open ${page.label} as a page`}
  >{children}</button>;
}

/** A file this conversation can open: one it saved (`local:`, `artifact:`), or a path on the computer. */
export function SessionResourceLink({ uri, children }: { uri: string; children: ReactNode }) {
  const activate = useContext(ResourceContext);
  const onClick = useMemo(() => () => {
    if (activate) activate(uri);
    else showToast("This conversation’s saved files are unavailable.", "warn");
  }, [activate, uri]);
  // No custom-scheme href can reach browser/system URL dispatch, including
  // modifier clicks, context menus, and a missing originating conversation.
  return <button type="button" className={RESOURCE_LINK} onClick={onClick} title={uri}>{children}</button>;
}
