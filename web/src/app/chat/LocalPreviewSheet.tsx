"use client";

import { ExternalLinkIcon, GlobeIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { JSX } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { readPairingToken } from "../../platform/browser-storage";
import { DaemonApi } from "../../runtime/rpc-client";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Notice } from "../ui/Notice";
import { BottomSheet } from "../ui/Sheet";

const COMMON_PORTS = [5173, 3000, 8080, 4321, 8000];

/**
 * Authenticated localhost dev-server preview sheet.
 *
 * Mints a short-lived, port-scoped capability path (`/p/{token}/`) via
 * `POST /api/preview/session` and mounts it inside a sandboxed iframe
 * (opaque origin, no `allow-same-origin`) so the phone can inspect a live
 * dev server running on the computer without exposing ports or leaking
 * the Pulse pairing token.
 */
export function LocalPreviewSheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const [detectedPorts, setDetectedPorts] = useState<number[]>([]);
  const [loadingPorts, setLoadingPorts] = useState(false);
  const [portInput, setPortInput] = useState("5173");
  const [active, setActive] = useState<{ port: number; url: string; nonce: number } | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPorts = useCallback(async () => {
    const token = readPairingToken();
    if (!token) return;
    setLoadingPorts(true);
    try {
      const ports = await new DaemonApi(token).previewPorts();
      setDetectedPorts(ports);
      if (ports.length > 0 && !active) {
        setPortInput(String(ports[0]));
      }
    } catch {
      // Non-fatal: user can still type any port manually.
    } finally {
      setLoadingPorts(false);
    }
  }, [active]);

  useEffect(() => {
    if (!open) return;
    void loadPorts();
  }, [open, loadPorts]);

  const openPort = useCallback(async (port: number) => {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      setError("Enter a port between 1024 and 65535.");
      return;
    }
    const token = readPairingToken();
    if (!token) {
      setError("Pair with your computer first.");
      return;
    }
    setOpening(true);
    setError(null);
    try {
      const session = await new DaemonApi(token).createPreviewSession(port);
      setPortInput(String(port));
      setActive({ port: session.port, url: session.url, nonce: Date.now() });
    } catch (e: unknown) {
      setError(humanizeDaemonError(e));
    } finally {
      setOpening(false);
    }
  }, []);

  const quickPorts = detectedPorts.length > 0 ? detectedPorts : COMMON_PORTS;

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={active ? `localhost:${active.port}` : "Preview localhost"}
      testId="local-preview-sheet"
    >
      <div className="flex h-[72dvh] min-h-0 flex-col gap-3 px-4 pb-4">
        <form
          className="flex shrink-0 items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void openPort(Number(portInput.trim()));
          }}
        >
          <div className="relative flex min-w-0 flex-1 items-center rounded-xl bg-surface-2 px-3">
            <span className="shrink-0 text-meta text-muted-foreground">localhost:</span>
            <input
              type="number"
              inputMode="numeric"
              min={1024}
              max={65535}
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              placeholder="5173"
              aria-label="Localhost port"
              data-testid="preview-port-input"
              className="h-11 min-w-0 flex-1 bg-transparent pl-1 text-ui text-foreground outline-none"
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            disabled={opening}
            data-testid="preview-open-button"
          >
            {opening ? <Spinner size={16} label="Opening" /> : "Open"}
          </Button>
          {active ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Reload preview"
                onClick={() => setActive((prev) => (prev ? { ...prev, nonce: Date.now() } : null))}
              >
                <RefreshCwIcon className="size-4" aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Open preview in new tab"
                onClick={() => window.open(active.url, "_blank", "noopener,noreferrer")}
              >
                <ExternalLinkIcon className="size-4" aria-hidden />
              </Button>
            </>
          ) : null}
        </form>

        <div className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto">
          <span className="shrink-0 text-meta text-muted-foreground">
            {detectedPorts.length > 0 ? "Listening:" : loadingPorts ? "Scanning…" : "Common:"}
          </span>
          {quickPorts.map((port) => (
            <button
              key={port}
              type="button"
              onClick={() => void openPort(port)}
              className="pressable shrink-0 rounded-full bg-surface-2 px-3 py-1.5 text-meta font-medium text-foreground active:bg-surface-3"
            >
              :{port}
            </button>
          ))}
        </div>

        {error ? (
          <Notice tone="danger" onDismiss={() => setError(null)}>
            {error}
          </Notice>
        ) : null}

        {active ? (
          <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-border bg-white">
            <iframe
              key={`${active.url}:${active.nonce}`}
              src={active.url}
              title={`Preview localhost:${active.port}`}
              sandbox="allow-scripts allow-forms allow-popups"
              referrerPolicy="no-referrer"
              className="h-full w-full border-0"
              data-testid="preview-iframe"
            />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-xl bg-surface-1 px-6 text-center text-muted-foreground">
            <GlobeIcon className="size-8 opacity-60" aria-hidden />
            <p className="text-ui font-medium text-foreground">Inspect a local dev server</p>
            <p className="max-w-xs text-meta">
              Pick a port listening on your computer to view it live over your existing connection.
            </p>
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
