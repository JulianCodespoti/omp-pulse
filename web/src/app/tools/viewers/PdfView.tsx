import { getDocument, PDFWorker, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import PdfWorkerThread from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker";
import jbig2Url from "pdfjs-dist/wasm/jbig2.wasm?url";
import openjpegUrl from "pdfjs-dist/wasm/openjpeg.wasm?url";
import { useContext, useEffect, useRef, useState } from "react";

import { CommentPill } from "@/app/comments/CommentPill";
import { FileSubject } from "@/app/comments/comment-host";
import { ImageViewer } from "@/app/parts/ImageViewer";
import { SheetLoading } from "@/app/ui/Sheet";
import { UnreadableFile } from "./office-zip";
import { useBlobUrl } from "./PictureView";

/** Longest side of a page opened full screen: sharp at 4× on a phone, and under every canvas limit. */
const ZOOM_PIXELS = 3_600;
/** Pages this near the visible part of the sheet are drawn; the rest hold only their shape. */
const NEAR = "120% 0px";

/**
 * pdf.js asks for its decoders by file name in a folder. The build renames
 * every file by its content, so the names are matched to their real addresses
 * here. Without them a scanned PDF opened as blank pages.
 */
class Decoders {
  async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
    const url = { "jbig2.wasm": jbig2Url, "openjpeg.wasm": openjpegUrl }[filename];
    if (!url) throw new Error(`No decoder ${filename}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Decoder ${filename}: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

function open(bytes: Uint8Array): { task: PDFDocumentLoadingTask; close: () => void } {
  const thread = new PdfWorkerThread();
  const worker = PDFWorker.create({ port: thread });
  const task = getDocument({ data: bytes, worker, wasmUrl: "/", BinaryDataFactory: Decoders, enableXfa: false });
  return { task, close: () => { void task.destroy().catch(() => undefined).then(() => { worker.destroy(); thread.terminate(); }); } };
}

/** A PDF as its pages, one under another. A tap opens a page full screen, where it zooms. */
export function PdfView({ bytes }: { bytes: Uint8Array }) {
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [shape, setShape] = useState(1.414);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    // pdf.js takes the buffer it is given for itself; a second read needs its own.
    const { task, close } = open(bytes.slice());
    let gone = false;
    (async () => {
      const loaded = await task.promise;
      const { width, height } = (await loaded.getPage(1)).getViewport({ scale: 1 });
      if (gone) return;
      setShape(height / width);
      setDocument(loaded);
    })().catch((cause: unknown) => {
      if (gone) return;
      const name = cause instanceof Error ? cause.name : "";
      setError(new UnreadableFile(name === "PasswordException"
        ? "This PDF needs a password."
        : "This PDF is damaged."));
    });
    return () => { gone = true; close(); };
  }, [bytes]);
  if (error) throw error;
  if (!document) return <SheetLoading label="Opening PDF…" />;
  return (
    <div className="space-y-3" data-testid="file-pdf">
      {document.numPages > 1 ? <p className="text-meta text-muted-foreground tabular-nums">{document.numPages} pages</p> : null}
      {Array.from({ length: document.numPages }, (_, index) => (
        <PdfPage key={index} document={document} number={index + 1} shape={shape} />
      ))}
    </div>
  );
}

function scroller(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

async function draw(page: PDFPageProxy, canvas: HTMLCanvasElement, scale: number, signal: AbortSignal): Promise<void> {
  const viewport = page.getViewport({ scale });
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const task = page.render({ canvas, viewport });
  signal.addEventListener("abort", () => task.cancel(), { once: true });
  await task.promise;
}

function PdfPage({ document, number, shape }: { document: PDFDocumentProxy; number: number; shape: number }) {
  const box = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(false);
  const [ratio, setRatio] = useState(shape);
  const [state, setState] = useState<"waiting" | "drawn" | "failed">("waiting");
  const [large, setLarge] = useState<Blob | null>(null);
  const [opening, setOpening] = useState(false);
  const [commenting, setCommenting] = useState(false);
  const file = useContext(FileSubject);
  const subject = file && { ...file, key: `${file.key}#${number}`, page: number };
  const largeUrl = useBlobUrl(large);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)!.isIntersecting), { root: scroller(element), rootMargin: NEAR });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const element = box.current;
    if (!near || !element) return;
    const stop = new AbortController();
    const canvas = window.document.createElement("canvas");
    canvas.className = "block size-full";
    (async () => {
      const page = await document.getPage(number);
      const { width, height } = page.getViewport({ scale: 1 });
      if (stop.signal.aborted) return;
      setRatio(height / width);
      await draw(page, canvas, (element.clientWidth * Math.min(window.devicePixelRatio || 1, 3)) / width, stop.signal);
      if (stop.signal.aborted) return;
      element.append(canvas);
      setState("drawn");
    })().catch(() => { if (!stop.signal.aborted) setState("failed"); });
    return () => {
      stop.abort();
      canvas.remove();
      // A detached canvas keeps its pixels (8 MB a page) until collected; an empty one does not.
      canvas.width = 0;
      setState("waiting");
    };
  }, [near, document, number]);
  const enlarge = async (toComment: boolean) => {
    if (opening) return;
    setOpening(true);
    setCommenting(toComment);
    try {
      const page = await document.getPage(number);
      const { width, height } = page.getViewport({ scale: 1 });
      const canvas = window.document.createElement("canvas");
      await draw(page, canvas, ZOOM_PIXELS / Math.max(width, height), new AbortController().signal);
      setLarge(await new Promise<Blob | null>((done) => { canvas.toBlob(done, "image/png"); }));
      canvas.width = 0;
    } catch {
      // The page itself already says what could not be drawn.
    } finally {
      setOpening(false);
    }
  };
  return (
    <div className="relative">
      <button
        ref={box}
        type="button"
        aria-label={`Open page ${number} full screen`}
        aria-busy={opening}
        data-testid="pdf-page"
        data-state={state}
        onClick={() => void enlarge(false)}
        style={{ aspectRatio: `1 / ${ratio}` }}
        className="block w-full overflow-hidden rounded-md border border-hairline bg-white outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {state === "failed" ? <span className="block p-4 text-meta text-neutral-600">Page {number} couldn’t be drawn.</span> : null}
      </button>
      {state === "drawn" ? <CommentPill subject={subject} onClick={() => void enlarge(true)} /> : null}
      {largeUrl ? <ImageViewer src={largeUrl} alt={`Page ${number}`} subject={subject} startCommenting={commenting} open onOpenChange={(next) => { if (!next) setLarge(null); }} /> : null}
    </div>
  );
}
