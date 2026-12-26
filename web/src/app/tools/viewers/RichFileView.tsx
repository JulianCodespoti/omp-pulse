import { fileIcon } from "../file-icon";
import { Component, Suspense, useCallback, useContext, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";

import { EmptyState } from "@/app/ui/EmptyState";
import { Notice } from "@/app/ui/Notice";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { retryableLazy } from "@/app/ui/retryable-lazy";
import { SheetClosingContext } from "@/app/ui/sheet-closing";
import { SheetLoading } from "@/app/ui/Sheet";
import type { FileKind } from "@/domain/file-kind";
import { fetchRawFile, RawFileError } from "@/runtime/raw-file";
import { PictureView, useBlobUrl } from "./PictureView";

interface DrawnFile {
  blob: Blob;
  name: string;
}

// Each reader is its own chunk: pdf.js alone is larger than the whole chat screen.
const READERS: Partial<Record<FileKind, ComponentType<DrawnFile>>> = {
  image: PictureView,
  video: VideoView,
  pdf: retryableLazy(async () => {
    const { PdfView } = await import("./PdfView");
    return { default: withBytes(PdfView, (bytes) => ({ bytes })) };
  }),
  word: retryableLazy(async () => {
    const [{ WordView }, { readWordDocument }] = await Promise.all([import("./WordView"), import("./docx")]);
    return { default: withBytes(WordView, (bytes) => ({ document: readWordDocument(bytes) })) };
  }),
  sheet: retryableLazy(async () => {
    const [{ WorkbookView }, { readWorkbook }] = await Promise.all([import("./SheetView"), import("./xlsx")]);
    return { default: withBytes(WorkbookView, (bytes) => ({ workbook: readWorkbook(bytes) })) };
  }),
  model: retryableLazy(async () => {
    const [{ ModelView }, { readStl }] = await Promise.all([import("./ModelView"), import("./stl")]);
    return { default: withBytes(ModelView, (bytes, name) => ({ mesh: readStl(bytes), name })) };
  }),
};

function VideoView({ blob, name }: DrawnFile) {
  const url = useBlobUrl(blob);
  const video = useRef<HTMLVideoElement>(null);
  const closing = useContext(SheetClosingContext);
  useEffect(() => {
    if (closing) video.current?.pause();
  }, [closing]);
  return url ? <video ref={video} src={url} controls playsInline preload="metadata" aria-label={name} data-testid="file-video" className="max-h-[70dvh] w-full rounded-lg bg-black" /> : null;
}

/** Draws `View` from the whole file, parsed once. A file that cannot be parsed throws to the boundary below. */
function withBytes<Props extends object>(View: ComponentType<Props>, parse: (bytes: Uint8Array, name: string) => Props) {
  return function BytesView({ blob, name }: DrawnFile) {
    const closing = useContext(SheetClosingContext);
    const [parsed, setParsed] = useState<{ props: Props } | { error: unknown } | null>(null);
    useEffect(() => {
      if (closing) return;
      let gone = false;
      blob.arrayBuffer().then((buffer) => {
        if (!gone) setParsed({ props: parse(new Uint8Array(buffer), name) });
      }).catch((error: unknown) => { if (!gone) setParsed({ error }); });
      return () => { gone = true; };
    }, [blob, name, closing]);
    if (!parsed) return <SheetLoading label="Opening…" />;
    if ("error" in parsed) throw parsed.error;
    return <View {...parsed.props} />;
  };
}

class ReaderBoundary extends Component<{ children: ReactNode; fallback: (error: unknown) => ReactNode }, { error: unknown; failed: boolean }> {
  state = { error: null as unknown, failed: false };
  static getDerivedStateFromError(error: unknown) { return { error, failed: true }; }
  render() { return this.state.failed ? this.props.fallback(this.state.error) : this.props.children; }
}

/**
 * A file drawn from its bytes: a picture, PDF, Word document, workbook, 3D
 * model or video. One that is damaged or too big says so and offers the way
 * out the viewer always had, another app.
 */
export function RichFileView({ session, path, name, kind, elsewhere }: {
  session: string;
  path: string;
  name: string;
  kind: FileKind;
  /** Download or Share, whichever this device can do. */
  elsewhere?: { label: string; onClick: () => void };
}) {
  const closing = useContext(SheetClosingContext);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    // Leave a decoded picture on screen but do not finish a late read into it.
    if (closing) return;
    const stop = new AbortController();
    setBlob(null);
    setError(null);
    fetchRawFile(session, path, stop.signal).then(
      (read) => { if (!stop.signal.aborted) setBlob(read); },
      (cause: unknown) => { if (!stop.signal.aborted) setError(cause); },
    );
    return () => stop.abort();
  }, [session, path, attempt, closing]);
  const unreadable = useCallback((cause: unknown) => {
    const Icon = fileIcon(name);
    return (
      <EmptyState icon={<Icon />} testId="file-unreadable"
        title={cause instanceof Error && cause.name === "UnreadableFile" ? cause.message : "This file couldn’t be shown."}
        description={elsewhere ? `${elsewhere.label} it to open it in another app.` : undefined}
        action={elsewhere} />
    );
  }, [elsewhere, name]);
  if (error) {
    const final = error instanceof RawFileError && [403, 404, 413].includes(error.status);
    return (
      <Notice tone="danger" testId="file-raw-error" action={final ? undefined : { label: "Retry", onClick: () => setAttempt((n) => n + 1) }}>
        {error instanceof RawFileError ? error.message : humanizeDaemonError(error)}
      </Notice>
    );
  }
  const Reader = READERS[kind];
  if (!Reader || !blob) return <SheetLoading label="Loading…" />;
  return (
    <ReaderBoundary key={attempt} fallback={unreadable}>
      <Suspense fallback={<SheetLoading label="Opening…" />}><Reader blob={blob} name={name} /></Suspense>
    </ReaderBoundary>
  );
}
