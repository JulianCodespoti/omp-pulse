import { BoxIcon, DownloadIcon, MessageSquarePlusIcon, Share2Icon, SquareDashedIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";

import { CommentPanel } from "@/app/comments/CommentPanel";
import { useCommentHost } from "@/app/comments/comment-host";
import { showToast } from "@/app/Notices";
import { Notice } from "@/app/ui/Notice";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { Stage, StageAction, StageBar } from "@/app/ui/Stage";
import { Spinner } from "@/components/ui/spinner";
import type { Point, ResultComment, SpotOf } from "@/domain/result-comment";
import { haptic } from "@/platform/haptic";
import { fileSaveMode, saveBlob } from "@/platform/native-shell";
import { fetchRawFile, RawFileError } from "@/runtime/raw-file";
import { project, visible, type Camera, type View } from "./model-camera";
import { controlModel, type ModelControls } from "./model-controls";
import type { XYZ } from "./model-geometry";
import type { ModelResult } from "./stl.worker";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  session: string;
  path: string;
}

type Inspection = Extract<SpotOf, { kind: "model" }>;
const NEXT: Record<View, View> = { iso: "front", front: "right", right: "top", top: "iso" };
const mm = (value: number) => Math.round(value * 100) / 100;

function readout({ at, to }: Inspection) {
  if (to) return `${mm(Math.hypot(at[0] - to[0], at[1] - to[1], at[2] - to[2]))} mm`;
  return `X ${mm(at[0])}   Y ${mm(at[1])}   Z ${mm(at[2])} mm`;
}

/** Paint just the measured segment. The draft paints the pin and its number on the copy it sends. */
async function picture(canvas: HTMLCanvasElement, frame: Camera, { at, to }: Inspection) {
  let source = canvas;
  if (to) {
    source = document.createElement("canvas");
    source.width = canvas.width;
    source.height = canvas.height;
    const context = source.getContext("2d");
    if (!context) return null;
    context.drawImage(canvas, 0, 0);
    context.scale(canvas.width / frame.width, canvas.height / frame.height);
    const start = project(frame, at), end = project(frame, to);
    context.beginPath();
    context.moveTo(start.x, start.y);
    context.lineTo(end.x, end.y);
    context.moveTo(end.x + 5, end.y);
    context.arc(end.x, end.y, 5, 0, Math.PI * 2);
    context.lineWidth = 4;
    context.strokeStyle = "#0009";
    context.stroke();
    context.lineWidth = 2;
    context.strokeStyle = "white";
    context.stroke();
  }
  const { promise, resolve } = Promise.withResolvers<Blob | null>();
  source.toBlob(resolve, "image/png");
  return promise;
}

export function ModelView({ open, onOpenChange, path, session }: Props) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const instance = useId();
  const host = useCommentHost(session);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const controls = useRef<ModelControls | null>(null);
  const busy = useRef(false);
  const marks = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLOutputElement>(null);
  const segment = useRef<SVGLineElement>(null);
  const start = useRef<SVGCircleElement>(null);
  const end = useRef<SVGCircleElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [result, setResult] = useState<(ModelResult & { retry?: boolean }) | null>(null);
  const [next, setNext] = useState<View>("front");
  const [edges, setEdges] = useState(true);
  const [selection, select] = useState<Inspection | null>(null);
  const [commenting, setCommenting] = useState(false);
  const [editing, edit] = useState<ResultComment | null>(null);
  const model = result && "model" in result ? result.model : null;
  const pins = host?.comments.flatMap((comment) => {
    const { place, subject, number } = comment;
    if (subject.path !== path || place.kind !== "spot" || place.of?.kind !== "model") return [];
    return [{ number, of: place.of, comment }];
  }) ?? [];
  const active = commenting && host;
  const draft = active && selection && !editing ? { number: host.comments.reduce((n, c) => Math.max(n, c.number + 1), 1), of: selection } : null;
  const displayed = draft ? [...pins, draft] : pins;
  const finish = () => {
    setCommenting(false);
    select(null);
    edit(null);
  };
  const back = () => {
    if (busy.current) return;
    if (active && selection) { select(null); edit(null); }
    else if (active) finish();
    else onOpenChange(false);
  };

  useEffect(() => {
    setBlob(null);
    setResult(null);
    if (!open) return;
    setNext("front");
    setEdges(true);
    finish();
    const abort = new AbortController();
    let reader: Worker | undefined;
    const failed = () => {
      reader?.terminate();
      setResult({ error: "This model couldn’t be opened.", retry: true });
    };
    fetchRawFile(session, path, abort.signal).then((file) => {
      if (abort.signal.aborted) return;
      setBlob(file);
      try {
        reader = new Worker(new URL("./stl.worker.ts", import.meta.url), { type: "module" });
        reader.onmessage = ({ data }: MessageEvent<ModelResult>) => {
          reader?.terminate();
          setResult(data);
        };
        reader.onerror = failed;
        reader.postMessage(file);
      } catch { failed(); }
    }, (cause: unknown) => {
      if (abort.signal.aborted) return;
      const retry = !(cause instanceof RawFileError && [403, 404, 413].includes(cause.status));
      setResult({ error: cause instanceof RawFileError ? cause.message : humanizeDaemonError(cause), retry });
    });
    return () => { abort.abort(); reader?.terminate(); };
  }, [open, session, path, attempt]);

  const tap = useEffectEvent((at: XYZ | null, point: Point, frame: Camera) => {
    if (!model || busy.current) return;
    if (active) {
      if (editing) return;
      const pin = pins.find(({ of }) => {
        const centre = project(frame, of.at);
        return Math.hypot(centre.x - point.x, centre.y - point.y) < 22 && visible(model, frame, of.at);
      });
      if (pin && !selection) {
        edit(pin.comment);
        select(pin.of);
      } else if (at) select({ kind: "model", at });
      else return;
    } else {
      select(at ? selection && !selection.to ? { ...selection, to: at } : { kind: "model", at } : null);
    }
    if (at) haptic("selection");
  });
  const overlay = useEffectEvent((frame: Camera) => {
    if (!model) return;
    if (marks.current) {
      displayed.forEach(({ of }, i) => {
        const pin = marks.current!.children[i] as HTMLElement;
        const { x, y } = project(frame, of.at);
        pin.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
        pin.style.opacity = visible(model, frame, of.at) ? "1" : "0.24";
      });
    }
    if (!selection) return;
    const a = project(frame, selection.at);
    const b = selection.to ? project(frame, selection.to) : a;
    const seen = visible(model, frame, selection.at);
    if (start.current) {
      start.current.setAttribute("cx", String(a.x));
      start.current.setAttribute("cy", String(a.y));
      start.current.style.opacity = seen ? "1" : "0.35";
    }
    if (selection.to && segment.current && end.current) {
      segment.current.setAttribute("x1", String(a.x));
      segment.current.setAttribute("y1", String(a.y));
      segment.current.setAttribute("x2", String(b.x));
      segment.current.setAttribute("y2", String(b.y));
      end.current.setAttribute("cx", String(b.x));
      end.current.setAttribute("cy", String(b.y));
      end.current.style.opacity = visible(model, frame, selection.to) ? "1" : "0.35";
    }
    if (label.current) {
      const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
      label.current.style.setProperty("--x", `${Math.max(0, Math.min(x, frame.width))}px`);
      label.current.style.top = `${y < 120 ? y + 44 : y - 44}px`;
    }
  });
  useLayoutEffect(() => {
    if (!open || !model || !canvas.current) return;
    const failed = () => setResult({ error: "This device couldn’t draw the model." });
    const control = controlModel(canvas.current, model, { tap, overlay, failed });
    if (!control) { failed(); return; }
    controls.current = control;
    return () => { control.release(); controls.current = null; };
  }, [open, model]);
  useLayoutEffect(() => {
    if (controls.current) overlay(controls.current.frame);
  });

  const save = async (note: string) => {
    const control = controls.current;
    if (!host || !control || !model || !selection) return "The model is no longer open.";
    if (editing) return host.save({ ...editing, note });
    const { frame } = control;
    const { width, height, x, y, scale, yaw, pitch } = frame;
    const inPicture = (at: XYZ, point = project(frame, at)) =>
      point.x >= 0 && point.y >= 0 && point.x <= width && point.y <= height && visible(model, frame, at);
    const point = project(frame, selection.at);
    if (!inPicture(selection.at, point) || (selection.to && !inPicture(selection.to))) {
      return selection.to ? "Bring both ends of the measurement back into view." : "Bring the pin back into view to include it in the picture.";
    }
    const drawn = control.snapshot();
    const image = drawn && await picture(drawn, frame, selection);
    if (!image) return "Couldn’t take a picture of the model. Try again.";
    // Two pins can share an attachment only if the underlying picture is identical.
    const key = JSON.stringify([path, instance, width, height, x, y, scale, yaw, pitch, edges, selection.to && selection]);
    const spot = { x: point.x / width, y: point.y / height, width: 0, height: 0 };
    return host.save({ subject: { path, session, name, key }, note, place: { kind: "spot", spot, of: selection } }, image);
  };
  const mode = blob && fileSaveMode(name, blob.type);
  const elsewhere = mode && blob ? {
    label: mode === "share" ? "Share" : "Download",
    icon: mode === "share" ? Share2Icon : DownloadIcon,
    onClick: () => { void saveBlob(blob, name).catch(() => showToast(mode === "share" ? "Couldn’t share this file." : "Couldn’t download this file.", "warn")); },
  } : undefined;
  return (
    <Stage open={open} onOpenChange={back} initialFocus={stage} title={name} onKeyDown={(event) => {
      if (event.ctrlKey || event.altKey || event.metaKey || event.target instanceof HTMLTextAreaElement) return;
      if (controls.current?.key(event.key)) event.preventDefault();
    }}>
      <div ref={stage} tabIndex={-1} className="relative min-h-0 flex-1 overflow-hidden outline-none">
        {model ? (
          <div data-testid="file-model" className="absolute inset-0">
            <canvas ref={canvas} role="img" aria-label={name} className="block size-full touch-none cursor-grab active:cursor-grabbing" />
            {selection && (
              <svg aria-hidden className="pointer-events-none absolute inset-0 size-full drop-shadow-[0_1px_2px_black]" stroke="white" strokeWidth="2" fill="black">
                {selection.to && <><line ref={segment} /><circle ref={end} r={5} /></>}
                {!active && <circle ref={start} r={5} />}
              </svg>
            )}
            <div ref={marks} className="pointer-events-none absolute inset-0">
              {displayed.map(({ number }) => (
                <span key={number} data-testid="model-pin" className="absolute left-0 top-0 flex size-6 items-center justify-center rounded-full bg-red-600 text-meta font-semibold text-white tabular-nums shadow-md ring-2 ring-white">{number}</span>
              ))}
            </div>
            {selection && (!active || selection.to) && (
              <output ref={label} data-testid="model-inspection" className="glass-pill pointer-events-none absolute w-max max-w-[calc(100%-1rem)] rounded-full px-3 py-2 text-center text-note whitespace-pre-wrap text-foreground tabular-nums"
                style={{ left: "var(--x)", translate: "clamp(calc(8px - var(--x)), -50%, calc(100vw - var(--x) - 100% - 8px)) -50%" }}>
                {readout(selection)}
              </output>
            )}
            <div data-testid="model-size" className="pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t from-black/65 to-transparent px-4 pt-6 pb-[max(1rem,env(safe-area-inset-bottom))] text-center text-note text-white/70 tabular-nums">
              {model.size.map(mm).join(" × ")} mm
            </div>
          </div>
        ) : (
          <div className="flex size-full items-center justify-center p-6">
            {result && "error" in result ? (
              <Notice className="max-w-sm" tone="warning" icon={BoxIcon} testId={blob ? "file-unreadable" : "file-raw-error"}
                action={result.retry ? { label: "Retry", onClick: () => setAttempt((n) => n + 1) } : elsewhere}>
                {result.error}
              </Notice>
            ) : <Spinner size={24} label="Opening model" />}
          </div>
        )}
        <StageBar>
          <StageAction Icon={XIcon} label={active ? selection ? "Cancel comment" : "Finish commenting" : "Close model"} onClick={back} />
          <div className="flex">
            {model && host && !active && (
              <StageAction Icon={MessageSquarePlusIcon} label="Comment on model" onClick={() => setCommenting(true)}>
                {pins.length || null}
              </StageAction>
            )}
            {model && (
              <>
                <StageAction Icon={BoxIcon} label={`Show ${next} view`} onClick={() => {
                  controls.current?.orient(next);
                  setNext(NEXT[next]);
                  haptic("selection");
                }} />
                <StageAction Icon={SquareDashedIcon} label="Show edges" aria-pressed={edges} className={edges ? undefined : "opacity-50"} onClick={() => {
                  controls.current?.edges(!edges);
                  setEdges(!edges);
                }} />
              </>
            )}
            {elsewhere && (model || (result && result.retry)) && <StageAction Icon={elsewhere.icon} label={elsewhere.label} onClick={elsewhere.onClick} />}
          </div>
        </StageBar>
      </div>
      {active && (
        <CommentPanel host={host} busy={busy} count={pins.length} target={selection ? editing ?? {} : null} hint="Tap the part to leave a comment"
          about={selection && !selection.to && <div className="pb-2 text-note whitespace-pre-wrap text-muted-foreground tabular-nums">{readout(selection)}</div>}
          onTarget={() => { select(null); edit(null); }} onSave={save} onDone={finish} onSent={finish} />
      )}
    </Stage>
  );
}
