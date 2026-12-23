"use client";

import { ImageIcon } from "lucide-react";
import { Children, useEffect, useRef, useState, type ReactNode } from "react";

import { showToast } from "@/app/Notices";
import { ImageViewer } from "@/app/parts/ImageViewer";
import { sandboxImageName } from "@/domain/sandbox-image";
import { readPairingToken } from "@/platform/browser-storage";
import { fetchWithDeadline } from "@/runtime/request";
import { localImageUrl } from "@/runtime/saved-image";
import { useResourceSession } from "./SessionResources";

type Loaded = { url: string; mimeType: string };

/** The author's label, or the file's name when the link text is the address itself. */
function describe(children: ReactNode, path: string): { label: ReactNode; text: string } {
  const name = sandboxImageName(path) ?? "image";
  const parts = Children.toArray(children);
  const only = parts.length === 1 && typeof parts[0] === "string" ? parts[0] : null;
  if (parts.length === 0 || only === path) return { label: name, text: name };
  const text = parts.every((part) => typeof part === "string" || typeof part === "number") ? parts.join("").trim() : "";
  return { label: children, text: text || name };
}

/**
 * A `[label](sandbox:/mnt/data/…)` link: a button, never an anchor, so the
 * reference cannot reach browser navigation. Activating it reads the picture
 * from the computer for this conversation (authenticated, nothing in the URL
 * but the conversation and the reference) and opens the zoomable image viewer.
 * A picture the computer does not have is said so plainly.
 */
export function SandboxImageLink({ path, children }: { path: string; children: ReactNode }) {
  const session = useResourceSession();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const objectUrl = useRef<string | null>(null);
  const { label, text } = describe(children, path);

  // The read and its object URL belong to this link.
  useEffect(() => () => {
    controller.current?.abort();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
  }, []);

  const activate = () => {
    if (loaded) {
      setOpen(true);
      return;
    }
    if (loading) return;
    if (!session) {
      showToast("This image can only be shown inside its conversation.", "warn");
      return;
    }
    const read = new AbortController();
    controller.current = read;
    setLoading(true);
    const token = readPairingToken();
    fetchWithDeadline(localImageUrl(session, path), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: read.signal,
    })
      .then(async (response) => {
        if (read.signal.aborted) return;
        if (!response.ok) {
          // The daemon answered that it has no such picture; anything else is the link.
          const gone = response.status === 400 || response.status === 403 || response.status === 404 || response.status === 410;
          if (gone) setUnavailable(true);
          showToast(gone ? "Sandbox image isn't available." : "Couldn't reach the computer. Try again.", "warn");
          return;
        }
        const blob = await response.blob();
        if (read.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        objectUrl.current = url;
        setUnavailable(false);
        setLoaded({ url, mimeType: blob.type || "" });
        setOpen(true);
      })
      .catch(() => {
        if (!read.signal.aborted) showToast("Couldn't reach the computer. Try again.", "warn");
      })
      .finally(() => {
        if (controller.current === read) setLoading(false);
      });
  };

  return (
    <>
      <button
        type="button"
        data-testid="sandbox-image-link"
        data-link-state={loading ? "loading" : unavailable ? "unavailable" : loaded ? "ready" : "idle"}
        aria-haspopup="dialog"
        aria-busy={loading || undefined}
        aria-label={unavailable ? `${text} (image isn't available)` : undefined}
        onClick={activate}
        className="inline break-all text-left underline decoration-primary/30 underline-offset-2"
      >
        <ImageIcon aria-hidden className="mr-1 inline size-[1em] -translate-y-px align-middle" />
        {label}
      </button>
      {loaded ? (
        <ImageViewer src={loaded.url} alt={text} mimeType={loaded.mimeType || undefined} open={open} onOpenChange={setOpen}
          subject={session ? { session, key: path, path, name: sandboxImageName(path) ?? text, exact: true } : null} />
      ) : null}
    </>
  );
}
