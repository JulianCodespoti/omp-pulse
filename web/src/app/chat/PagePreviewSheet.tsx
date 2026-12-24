"use client";

import { ExternalLinkIcon, GlobeIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { JSX } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { previewAddress, type PageLink } from "../../domain/page-link";
import { readPairingToken } from "../../platform/browser-storage";
import { isPhoneMode } from "../../platform/local-mode";
import { DaemonApi } from "../../runtime/rpc-client";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { Notice } from "../ui/Notice";
import { BottomSheet } from "../ui/Sheet";

const COMMON_PORTS = [5173, 3000, 8080, 4321, 8000];

/**
 * A page on the computer, shown on the phone: a localhost dev server or an
 * HTML file an agent wrote. The one route for both: the session menu's
 * "Preview localhost…" opens it with no target, and a tapped link in the
 * transcript (`domain/page-link.ts`) opens it with one.
 *
 * Mints a short-lived capability path (`/p/{token}/`) via
 * `POST /api/preview/session` (a port) or `POST /api/preview/file` (a file)
 * and mounts it inside a sandboxed iframe (opaque origin, no
 * `allow-same-origin`) so the page can never read the Pulse pairing token.
 * The daemon also sends `Content-Security-Policy: sandbox` on every preview
 * response, which keeps "Open in new tab" just as contained.
 */
export function PagePreviewSheet({
  open,
  onOpenChange,
  target = null,
  sessionPath = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The link that was tapped; none for the session menu's port picker. */
  target?: PageLink | null;
  /** The conversation the link belongs to: the daemon resolves a file against it. */
  sessionPath?: string | null;
}): JSX.Element {
  const [detectedPorts, setDetectedPorts] = useState<number[]>([]);
  const [loadingPorts, setLoadingPorts] = useState(false);
  const [portInput, setPortInput] = useState(target?.kind === "port" ? String(target.port) : "5173");
  const [active, setActive] = useState<{ page: PageLink; title: string; url: string; nonce: number } | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A late answer for a page the sheet has moved on from must not replace it.
  const generation = useRef(0);
  const edited = useRef(false);

  const loadPorts = useCallback(async () => {
    const token = readPairingToken();
    if (!token) return;
    const current = generation.current;
    setLoadingPorts(true);
    try {
      const ports = await new DaemonApi(token).previewPorts();
      if (current !== generation.current || token !== readPairingToken()) return;
      setDetectedPorts(ports);
      if (ports.length > 0 && !edited.current) {
        setPortInput(String(ports[0]));
      }
    } catch {
      // Non-fatal: user can still type any port manually.
    } finally {
      if (current === generation.current) setLoadingPorts(false);
    }
  }, []);

  const openPage = useCallback(async (page: PageLink) => {
    if (page.kind === "port" && (!Number.isInteger(page.port) || page.port < 1024 || page.port > 65535)) {
      setError("Enter a port between 1024 and 65535.");
      return;
    }
    const token = readPairingToken();
    if (!token) {
      setError(isPhoneMode() ? "Phone mode isn’t ready yet." : "Pair with your computer first.");
      return;
    }
    if (page.kind === "file" && !sessionPath) {
      setError("This chat’s files are unavailable.");
      return;
    }
    const current = ++generation.current;
    setLoadingPorts(false);
    setOpening(true);
    setError(null);
    try {
      const api = new DaemonApi(token);
      if (page.kind === "port") {
        const session = await api.createPreviewSession(page.port);
        if (current !== generation.current || token !== readPairingToken()) return;
        setPortInput(String(session.port) + (page.path === "/" ? "" : page.path));
        // The capability path ends in `/`; the link's own path follows it.
        setActive({ page, title: page.label, url: session.url + page.path.slice(1), nonce: current });
      } else {
        const preview = await api.createFilePreview(sessionPath!, page.path);
        if (current !== generation.current || token !== readPairingToken()) return;
        setActive({ page, title: preview.name || page.label, url: preview.url, nonce: current });
      }
    } catch (e: unknown) {
      if (current === generation.current) setError(humanizeDaemonError(e));
    } finally {
      if (current === generation.current) setOpening(false);
    }
  }, [sessionPath]);

  const openPort = useCallback((port: number) => {
    void openPage({ kind: "port", port, path: "/", label: `localhost:${port}` });
  }, [openPage]);

  useLayoutEffect(() => {
    setActive(null);
    setError(null);
    setOpening(false);
    setLoadingPorts(false);
    setDetectedPorts([]);
    setPortInput(target?.kind === "port" ? String(target.port) : "5173");
    edited.current = false;
    if (!open) return;
    if (target) void openPage(target);
    else void loadPorts();
    return () => { generation.current++; };
  }, [open, target, openPage, loadPorts]);

  const portMode = !target || target.kind === "port";
  const quickPorts = detectedPorts.length > 0 ? detectedPorts : COMMON_PORTS;
  const title = active?.title ?? target?.label ?? "Preview localhost";

  const pageActions = active ? (
    <span className="flex items-center gap-3">
      <IconAction Icon={RefreshCwIcon} label="Reload preview" disabled={opening} onClick={() => void openPage(active.page)} />
      <IconAction Icon={ExternalLinkIcon} label="Open preview in new tab" onClick={() => window.open(active.url, "_blank", "noopener,noreferrer")} />
    </span>
  ) : null;

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={target?.path}
      headerActions={pageActions}
      testId="page-preview-sheet"
    >
      <div className="flex h-[72dvh] min-h-0 flex-col gap-3 pb-2">
        {portMode ? (
          <form
            className="flex shrink-0 items-center gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              const page = previewAddress(portInput);
              if (page) void openPage(page);
              else setError("Enter a port or a local address");
            }}
          >
              <Input
                type="text"
                inputMode="url"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                disabled={opening}
                value={portInput}
                onChange={(e) => { edited.current = true; setPortInput(e.target.value); setError(null); }}
                placeholder="Port or address"
                aria-label="Localhost port or address"
                data-testid="preview-port-input"
                className="min-w-0 flex-1"
              />
            <Button
              type="submit"
              variant="primary"
              disabled={opening}
              data-testid="preview-open-button"
            >
              {opening ? <Spinner size={16} label="Opening" /> : "Open"}
            </Button>
          </form>
        ) : null}

        {!target ? (
          <div className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto">
            {loadingPorts ? <Spinner size={16} label="Looking for open ports" /> : null}
            {quickPorts.map((port) => (
              <button
                key={port}
                type="button"
                onClick={() => openPort(port)}
                className="pressable min-h-11 shrink-0 px-3 text-ui tabular-nums text-primary-text"
              >
                {port}
              </button>
            ))}
          </div>
        ) : null}

        {error ? (
          <Notice tone="danger" onDismiss={() => setError(null)}>
            {error}
          </Notice>
        ) : null}

        {active ? (
          <div className="min-h-0 flex-1 overflow-hidden rounded-xl bg-white">
            <iframe
              key={`${active.url}:${active.nonce}`}
              src={active.url}
              title={`Preview ${active.title}`}
              sandbox="allow-scripts allow-forms allow-popups allow-modals"
              referrerPolicy="no-referrer"
              className="h-full w-full border-0"
              data-testid="preview-iframe"
            />
          </div>
        ) : target && opening ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <Spinner size={20} label="Opening page" />
          </div>
        ) : target ? null : (
          <EmptyState icon={<GlobeIcon />} title="Pick a port" />
        )}
      </div>
    </BottomSheet>
  );
}
