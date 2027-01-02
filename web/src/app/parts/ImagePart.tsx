"use client";

import { ImageOffIcon, SquareSplitHorizontalIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";

import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { PictureSet, usePictureSet } from "@/app/parts/PictureSet";
import { prefersReducedMotion } from "@/platform/appearance";
import { readPairingToken } from "@/platform/browser-storage";
import { onDaemonReachable } from "@/runtime/daemon-reachability";
import { fetchWithDeadline } from "@/runtime/request";
import {
  canSaveImages,
  classifyImageSrc,
  importSavedImage,
  localImageUrl,
  noteImageSaveRefused,
  SaveImageError,
  safeImageWidth,
  savedImageUrl,
} from "@/runtime/saved-image";
import { rawFileUrl } from "@/runtime/raw-file";
import { resolveInFolder } from "@/domain/page-link";
import { pictureName } from "@/domain/picture-pairs";
import type { CommentSubject } from "@/domain/result-comment";
import { fileKind } from "@/domain/file-kind";
import { imageBox, noteImageSize } from "./image-sizes";
import { forgetPicture, keepPicture, keptPicture, releasePicture, takePicture } from "./kept-pictures";
import { DocumentFolder, useResourceSession } from "./SessionResources";

type ImagePartProps = {
  src: string | null;
  alt?: string;
  mimeType: string;
  /** The author's `<img width>`, already parsed to an integer; used only if 1..4096. */
  width?: number;
  /** One of the small pictures over a run's work. */
  thumbnail?: boolean;
};

/** The box `WorkFold` gives each. */
const THUMBNAIL_BOX: CSSProperties = { width: "100%", maxWidth: "none", height: "9rem", margin: 0, overflow: "hidden" };

/** Waits before each automatic retry of an unreachable image; the last repeats. */
const IMAGE_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
/** Start reading a screen and a half before the image scrolls in. */
const NEAR_VIEWPORT = "150% 0px";

/** `missing`: the daemon has no such blob. `waiting`: it could not be reached. */
type Failure = "missing" | "waiting" | "decode";

type SaveState = { phase: "idle" } | { phase: "saving" } | { phase: "error"; message: string };
const IDLE: SaveState = { phase: "idle" };

const BLOCKED_TEXT = {
  scheme: "This image link type isn't supported",
  credentials: "This image link contains a login, so it isn't loaded",
  address: "This image link isn't valid",
} as const;

/**
 * INVARIANT: a daemon image is read only once it is near the viewport. A run
 * stacked 19 screenshots (4.5 MB decoded each) and fetched them all on mount,
 * with the phone already out of swap. Without IntersectionObserver it reads
 * at once.
 */
export function ImagePart(props: ImagePartProps) {
  return usePictureSet() ? <PlacedImage {...props} /> : <PictureSet><PlacedImage {...props} /></PictureSet>;
}

function PlacedImage(props: ImagePartProps) {
  const own = useId();
  const id = props.src ?? own;
  const place = useRef<HTMLElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const session = useResourceSession();
  useEffect(() => {
    if (near || !anchor) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      // The chat scrolls inside its own container, which would clip a margin on the viewport.
      { root: anchor.closest(".chat-scroll"), rootMargin: NEAR_VIEWPORT },
    );
    observer.observe(anchor);
    return () => observer.disconnect();
  }, [anchor, near]);
  const anchorRef = useCallback((element: HTMLElement | null) => {
    place.current = element;
    setAnchor(element);
  }, []);
  // Stable: the automatic retry timer must survive parent re-renders.
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // A different source, conversation or retry must not inherit the old image,
  // error, save state or viewer.
  return (
    <ImageResource
      key={JSON.stringify([props.src, session, attempt])}
      {...props}
      id={id}
      place={place}
      session={session}
      near={near}
      onNear={() => setNear(true)}
      anchorRef={anchorRef}
      attempt={attempt}
      onRetry={retry}
    />
  );
}

function ImageResource({ src, alt, mimeType, width, thumbnail = false, id, place, session, near, onNear, anchorRef, attempt, onRetry }: ImagePartProps & {
  /** Its name in the {@link PictureSet}, and the element that stands for it there. */
  id: string;
  place: RefObject<HTMLElement | null>;
  session: string | null;
  near: boolean;
  onNear: () => void;
  anchorRef: (element: HTMLElement | null) => void;
  attempt: number;
  onRetry: () => void;
}) {
  const pictures = usePictureSet();
  const source = classifyImageSrc(src);
  // Seen before: there from the first frame, without the tile.
  const [seen] = useState(() => source.kind === "blob" ? keptPicture(`/api/blob/${source.hash}`) : null);
  const [blobUrl, setBlobUrl] = useState(seen);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [settled, setSettled] = useState(false);
  const [isWide, setIsWide] = useState(false);
  // A remote image the conversation has no saved copy of: shown from its own host.
  const [unsaved, setUnsaved] = useState(false);
  const [canSave, setCanSave] = useState(false);
  const [save, setSave] = useState<SaveState>(IDLE);
  // Bumped after a successful import to read the saved copy.
  const [importRead, setImportRead] = useState(0);
  const importing = useRef(false);
  const saveController = useRef<AbortController | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const fromHeight = useRef(0);
  const folder = useContext(DocumentFolder);
  const widthPx = safeImageWidth(width);
  // The daemon URL to read, if any: a `blob:sha256:<hash>` from omp's blob dir,
  // a file on the computer for this conversation (absolute or relative to its
  // project), or the conversation's saved copy of a remote image. Remote images
  // with no conversation are only ever shown directly.
  const readUrl = (() => {
    switch (source.kind) {
      case "blob": return `/api/blob/${source.hash}`;
      case "computer":
        if (!session) return "";
        // `/api/image` serves what the conversation embeds; a document's own pictures are files beside it.
        return folder === null ? localImageUrl(session, source.path) : rawFileUrl(session, resolveInFolder(folder, source.path));
      case "sandbox": return session ? localImageUrl(session, source.path) : "";
      // Only an address the computer can save has a saved copy to look for.
      case "remote": return session && source.saveKey ? savedImageUrl(session, source.saveKey) : "";
      default: return "";
    }
  })();
  const remote = source.kind === "remote" ? source : null;
  const probesSaved = remote !== null && readUrl !== "";
  const showsDirect = remote !== null && (!probesSaved || unsaved);
  const name = source.kind === "blob" ? source.hash : readUrl || remote?.url || "";
  const box = settled || widthPx ? undefined : thumbnail ? THUMBNAIL_BOX : imageBox(name);
  const isFixed = source.kind === "blob";
  useEffect(() => {
    if (!readUrl) return;
    const ready = isFixed ? takePicture(readUrl) : null;
    if (ready) {
      setBlobUrl(ready);
      return () => releasePicture(readUrl);
    }
    if (isFixed) setBlobUrl(null);
    if (!near) return;
    let cancelled = false;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    const token = readPairingToken();
    // Deadline, not a bare fetch: on a stalled link the "Loading image…" tile
    // spun forever. A timeout lands in the catch below, i.e. "waiting" + retry.
    fetchWithDeadline(readUrl, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          if (cancelled) return;
          // Not saved yet is the ordinary answer for a remote image: show it
          // from its host, with the Save control.
          if (probesSaved && (res.status === 400 || res.status === 403 || res.status === 404 || res.status === 410)) {
            if (importing.current) {
              importing.current = false;
              setSave({ phase: "error", message: "The computer saved the image but can't find it. Try saving again." });
            }
            setUnsaved(true);
            return;
          }
          // The daemon answered that it has no such image: retrying on a
          // timer cannot help. Any other answer (a proxy error) is the link.
          setSave((state) => (state.phase === "saving" ? IDLE : state));
          setFailure(res.status === 400 || res.status === 403 || res.status === 404 || res.status === 410 ? "missing" : "waiting");
          return;
        }
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = isFixed ? keepPicture(readUrl, blob) : URL.createObjectURL(blob);
        importing.current = false;
        setBlobUrl(objectUrl);
        setUnsaved(false);
        setFailure(null);
        setSave(IDLE);
      })
      .catch(() => {
        if (cancelled) return;
        setSave((state) => (state.phase === "saving" ? IDLE : state));
        setFailure("waiting");
      });
    return () => {
      cancelled = true;
      // This resource owns its read, including a still-streaming response body.
      controller.abort();
      if (!objectUrl) return;
      if (isFixed) releasePicture(readUrl);
      else URL.revokeObjectURL(objectUrl);
    };
  }, [readUrl, isFixed, near, probesSaved, importRead]);
  // Whether this device may save is asked only when there is something to save.
  useEffect(() => {
    if (!unsaved) return;
    let cancelled = false;
    void canSaveImages().then((allowed) => {
      if (!cancelled) setCanSave(allowed);
    });
    return () => { cancelled = true; };
  }, [unsaved]);
  // Leaving the image abandons its import; a late answer changes nothing.
  useEffect(() => () => saveController.current?.abort(), []);
  useEffect(() => {
    if (failure !== "missing" && failure !== "waiting") return;
    // The daemon is back, possibly restarted with the blob it lacked before.
    const stopReachable = onDaemonReachable(onRetry);
    if (failure === "missing") return stopReachable;
    const timer = window.setTimeout(onRetry, IMAGE_RETRY_DELAYS_MS[Math.min(attempt, IMAGE_RETRY_DELAYS_MS.length - 1)]);
    window.addEventListener("online", onRetry);
    return () => {
      stopReachable();
      window.clearTimeout(timer);
      window.removeEventListener("online", onRetry);
    };
  }, [attempt, failure, onRetry]);
  // The picture arrives in the tile's box (invisible) and glides to its natural
  // height in one transition. Without it a screenshot replaced a 160x120 tile
  // in a single frame and the transcript jumped under the reader's thumb. No
  // dimensions travel with an image part, so the natural height is measured,
  // and one that was measured before has had its own box all along (`imageBox`).
  useLayoutEffect(() => {
    const img = imgRef.current;
    const from = fromHeight.current;
    if (!settled || !img || from <= 0 || prefersReducedMotion()) return;
    const to = img.offsetHeight;
    if (to === from) return;
    img.style.height = `${from}px`;
    img.style.opacity = "0";
    void img.offsetHeight;
    img.style.transition = "height 200ms var(--ease-smooth), opacity 200ms var(--ease-smooth)";
    img.style.height = `${to}px`;
    img.style.opacity = "1";
    const clear = () => {
      img.style.transition = "";
      img.style.height = "";
      img.style.opacity = "";
    };
    img.addEventListener("transitionend", clear, { once: true });
    return () => {
      img.removeEventListener("transitionend", clear);
      clear();
    };
  }, [settled]);

  const imageSrc = blobUrl ?? (remote ? remote.url : source.kind === "inline" ? source.src : "");
  const filePath = source.kind === "computer" ? resolveInFolder(folder ?? "", source.path) : source.kind === "sandbox" ? source.path : null;
  const address = filePath ?? remote?.url ?? null;
  const label = useMemo(() => pictureName(alt, address), [alt, address]);
  const [before, offer] = useState<string | null>(null);
  // A picture straight from another host cannot be read back to be marked.
  const subject: CommentSubject | null = session && (blobUrl || source.kind === "inline") ? {
    session, key: address ?? imageSrc, path: address,
    name: address === null ? alt ?? "" : address.split(/[\\/]/).at(-1) || address,
    exact: filePath !== null && fileKind(filePath) === "image",
  } : null;
  // Straight from its host, a picture that failed there cannot be shown larger either.
  const largeSrc = failure !== null || (readUrl && !showsDirect && !blobUrl) ? null : imageSrc || null;
  // Keep a broken half available to a named pair, even when its neighbour loads first.
  const isShown = source.kind !== "none" && source.kind !== "blocked" && (label !== null || (failure !== "missing" && failure !== "decode"));
  const subjectKey = subject && JSON.stringify(subject);
  useLayoutEffect(() => {
    if (!pictures || !isShown) return;
    return pictures.put(id, { src: largeSrc, alt, mimeType, subject, failed: failure !== null, node: () => place.current, load: onNear, label, offer });
    // `subject` is another object each time, and `onNear` does the same each time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pictures, id, isShown, largeSrc, alt, mimeType, subjectKey, failure, label]);

  const saveImage = () => {
    if (!remote?.saveKey || !session || importing.current || save.phase === "saving") return;
    const controller = new AbortController();
    saveController.current = controller;
    setSave({ phase: "saving" });
    importSavedImage(session, remote.saveKey, remote.host, controller.signal).then(
      () => {
        if (controller.signal.aborted) return;
        importing.current = true;
        setImportRead((n) => n + 1);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof SaveImageError && error.deviceReadOnly) {
          noteImageSaveRefused();
          setCanSave(false);
        }
        setSave({ phase: "error", message: error instanceof Error ? error.message : "Couldn't save the image. Try again." });
      },
    );
  };
  const saveControl = remote && unsaved && canSave ? (
    <button
      type="button"
      data-testid="image-save"
      disabled={save.phase === "saving"}
      aria-busy={save.phase === "saving"}
      aria-label={save.phase === "saving" ? undefined : `Save image from ${remote.host} to chat`}
      onClick={saveImage}
      className="relative font-medium text-primary-text outline-none after:absolute after:-inset-x-2 after:-inset-y-3.5 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
    >
      {save.phase === "saving" ? "Saving…" : save.phase === "error" ? "Try saving again" : "Save image to chat"}
    </button>
  ) : null;
  const saveError = save.phase === "error" ? (
    <span role="alert" data-testid="image-save-error" className="basis-full text-danger">{save.message}</span>
  ) : null;

  if (source.kind === "none") {
    // Accurate in both modes: on the phone runtime omp's host IS this device,
    // so "on your computer" would be wrong there.
    return <ImageTile state="absent" icon={<ImageOffIcon aria-hidden className="size-5" />}>Image not on this device</ImageTile>;
  }
  if (source.kind === "blocked") {
    return <ImageTile state="blocked" icon={<ImageOffIcon aria-hidden className="size-5" />}>{BLOCKED_TEXT[source.reason]}</ImageTile>;
  }
  if ((source.kind === "computer" || source.kind === "sandbox") && !session) {
    return <ImageTile state="absent" icon={<ImageOffIcon aria-hidden className="size-5" />}>This image can only be shown inside its chat</ImageTile>;
  }
  if (failure === "missing") {
    return <ImageTile anchorRef={anchorRef} state="missing" icon={<ImageOffIcon aria-hidden className="size-5" />} role="status" onRetry={onRetry}>
      {source.kind === "sandbox" ? "Sandbox image isn't available" : "Image is no longer available"}
    </ImageTile>;
  }
  if (failure === "waiting") {
    return <ImageTile anchorRef={anchorRef} state="waiting" icon={<Spinner size={20} label={null} />} role="status" onRetry={onRetry}>Waiting for the connection…</ImageTile>;
  }
  if (failure === "decode") {
    const fromHost = showsDirect && !blobUrl && remote;
    return (
      <ImageTile
        anchorRef={anchorRef}
        state={fromHost ? "remote-failed" : "failed"}
        icon={<ImageOffIcon aria-hidden className="size-5" />}
        role="alert"
        onRetry={onRetry}
        action={fromHost ? <>{saveControl}{saveError}</> : undefined}
      >
        {fromHost ? `Couldn't load image from ${fromHost.host}` : "Couldn't load image"}
      </ImageTile>
    );
  }
  if (readUrl && !showsDirect && !blobUrl) {
    return <ImageTile anchorRef={anchorRef} box={box} state="loading" icon={<Spinner size={20} label={null} />} role="status">Loading image…</ImageTile>;
  }
  const rowState = !remote ? null
    : blobUrl ? "saved"
      : save.phase === "saving" ? "saving"
        : save.phase === "error" ? "save-failed"
          : "unsaved";
  const image = (
    <button
      type="button"
      data-testid="image-open"
      aria-label={alt ? `Open image: ${alt}` : "Open image"}
      ref={place as RefObject<HTMLButtonElement | null>}
      // An agent's picture is a phone's or a desktop's screen: the one is best filled, the other shown whole.
      data-wide={settled && isWide ? "" : undefined}
      onClick={(event) => pictures?.open(id, event.currentTarget)}
      style={!settled && widthPx ? { maxWidth: `${widthPx}px` } : box}
      className={cn(
        "not-prose my-2 block cursor-zoom-in rounded-lg focus-visible:outline-2 focus-visible:outline-ring",
        // Same box as ImageTile until the bytes are decoded.
        settled ? "min-h-11 min-w-11 max-w-full" : "w-full max-w-[20rem] bg-surface-1",
      )}
    >
      {/* The picture itself, rounded, with no frame (no boxes). A tall
            screenshot is bounded by the viewport; the viewer shows it whole.
            Until it has loaded it fills the tile's box, so the transcript does
            not jump when the bytes arrive; the layout effect then glides it to
            its natural height. */}
      <img
        ref={imgRef}
        src={imageSrc}
        alt={alt ?? ""}
        loading="lazy"
        // Another host's picture learns nothing about this app's address.
        referrerPolicy={remote && !blobUrl ? "no-referrer" : undefined}
        style={settled && widthPx ? { width: `min(${widthPx}px, 100%)` } : undefined}
        onLoad={(event) => {
          if (settled) return;
          noteImageSize(name, event.currentTarget.naturalWidth, event.currentTarget.naturalHeight);
          fromHeight.current = event.currentTarget.offsetHeight;
          setIsWide(event.currentTarget.naturalWidth > event.currentTarget.naturalHeight);
          setSettled(true);
        }}
        onError={() => {
          // Retry reads it again.
          if (isFixed) forgetPicture(readUrl);
          setFailure(remote && !blobUrl && typeof navigator !== "undefined" && navigator.onLine === false ? "waiting" : "decode");
        }}
        className={cn(
          "rounded-lg border border-hairline",
          settled ? "max-h-[60dvh] max-w-full" : box ? cn("size-full", !seen && "opacity-0") : "aspect-[4/3] w-full object-contain opacity-0",
        )}
      />
    </button>
  );
  return (
    <>
      {label?.side === "after" ? (
        <span
          className={cn("not-prose relative block", thumbnail ? "size-full" : settled ? "w-fit max-w-full" : "w-full")}
          style={!thumbnail && settled && widthPx ? { width: widthPx } : undefined}
        >
          {image}
          {before && (
            <button
              type="button"
              aria-label="Compare images"
              className="pressable absolute top-0.5 left-0.5 grid size-11! min-h-[44px] min-w-[44px] place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => pictures?.compare(before, id)}
            >
              <span className="glass-pill grid size-8 place-items-center rounded-full text-foreground">
                <SquareSplitHorizontalIcon aria-hidden className="size-4.5" strokeWidth={1.75} />
              </span>
            </button>
          )}
        </span>
      ) : image}
      {remote ? (
        <div
          data-testid="image-source"
          data-image-state={rowState}
          data-can-save={canSave && unsaved ? "true" : "false"}
          className="not-prose -mt-1 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-muted-foreground"
        >
          <span data-testid="image-host">
            {blobUrl ? "Saved to chat · " : ""}From {remote.host}
            {!blobUrl && !remote.saveKey ? (remote.url.startsWith("http:") ? " · not secure, can't be saved" : " · can't be saved from this link") : ""}
          </span>
          {saveControl}
          {save.phase === "saving" ? <span role="status" className="sr-only">Saving image to chat</span> : null}
          {saveError}
        </div>
      ) : null}
    </>
  );
}

/**
 * The image's place when there is no picture to show: a thumbnail-shaped
 * tile, one short line, nothing that looks like an error card. Retry stays
 * for the impatient; the automatic retry runs regardless.
 */
function ImageTile({ icon, children, role, onRetry, anchorRef, box, state, action }: {
  icon: ReactNode;
  children: ReactNode;
  role?: "status" | "alert";
  onRetry?: () => void;
  /** The near-viewport observer's target while the read is deferred. */
  anchorRef?: (element: HTMLElement | null) => void;
  /** The room the picture is known to need. */
  box?: CSSProperties;
  /** Why there is no picture; for tests and screenshots. */
  state: string;
  /** What else the reader can do here, e.g. Save image to conversation. */
  action?: ReactNode;
}) {
  return (
    <div
      ref={anchorRef}
      role={role}
      data-testid="image-tile"
      data-image-state={state}
      style={box}
      className="not-prose my-2 flex aspect-[4/3] w-full max-w-[20rem] flex-col items-center justify-center gap-2 rounded-lg bg-surface-1 px-3 text-center text-meta text-muted-foreground"
    >
      {icon}
      {children}
      {action}
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="relative font-medium text-primary-text outline-none after:absolute after:-inset-x-3 after:-inset-y-3.5 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
        >
          Retry
        </button>
      ) : null}
    </div>
  );
}
