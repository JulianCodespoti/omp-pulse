import { useLayoutEffect, useState, type RefObject } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { drawnArea, spotAt, spotHandle, type Area, type CommentSubject, type Point, type Spot } from "@/domain/result-comment";
import { haptic } from "@/platform/haptic";
import { readPictureBlob } from "@/runtime/raw-file";
import { CommentEditor } from "./CommentEditor";
import { useCommentHost } from "./comment-host";

/** How near a finger has to land to a mark to mean the comment it belongs to. */
const MARK_REACH_PX = 24;
/** A drag shorter than this was a tap by a finger that slipped. */
const MIN_BOX_PX = 16;

/** The spot being written about; `number` once its comment is in the draft. */
interface Target {
  spot: Spot;
  number?: number;
  note?: string;
}

/**
 * Commenting on the picture a viewer shows. The viewer keeps its own gestures
 * and hands over the ones that mean "here", and only while this is `active`:
 * a tap that may also zoom or close the picture cannot be trusted to mean a
 * place.
 */
export function usePictureComments({ subject, open, startCommenting, image, onDone }: {
  subject: CommentSubject | null | undefined;
  open: boolean;
  /** Opened from a Comment button: the first tap already means a place. */
  startCommenting: boolean;
  image: RefObject<HTMLImageElement | null>;
  /** Finished, by a person who never asked for the picture on its own. */
  onDone: () => void;
}) {
  const host = useCommentHost(open ? subject?.session : null);
  const [on, setOn] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const [drawing, setDrawing] = useState<Spot | null>(null);
  useLayoutEffect(() => {
    setOn(open && startCommenting);
    setTarget(null);
    setDrawing(null);
    // `startCommenting` says how a visit begins; changing it neither ends one nor begins another.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, subject?.key]);
  const comments = host && subject
    ? host.comments.flatMap(({ number, note, subject: { key }, place }) => (key === subject.key && place.kind === "spot" ? [{ number, note, spot: place.spot }] : []))
    : [];

  /** Where the picture is on the screen now, zoomed and moved as it is. */
  const area = (): Area | null => {
    const element = image.current;
    if (!element?.naturalWidth) return null;
    return drawnArea(element.getBoundingClientRect(), { width: element.naturalWidth, height: element.naturalHeight });
  };
  const aim = (from: Point, to?: Point) => {
    const shown = area();
    const spot = shown && spotAt(shown, from, to);
    setDrawing(null);
    if (!spot) return;
    haptic("selection");
    // Another tap moves the spot and keeps the words already written about it.
    setTarget((held) => ({ ...held, spot }));
  };
  const finish = () => {
    setOn(false);
    if (startCommenting) onDone();
  };

  return {
    active: on && host !== null && !!subject,
    /** Null where nothing can be sent from this chat. */
    start: host && subject ? () => setOn(true) : null,
    count: comments.length,
    /** One step back: from the words to the picture, then out of commenting. */
    leave: () => (target ? setTarget(null) : finish()),
    tap: (at: Point) => {
      const shown = target ? null : area();
      let nearest: Target | null = null;
      let reach = MARK_REACH_PX;
      if (shown) for (const comment of comments) {
        const handle = spotHandle(shown, comment.spot);
        const distance = Math.hypot(handle.x - at.x, handle.y - at.y);
        if (distance <= reach) { nearest = comment; reach = distance; }
      }
      if (nearest) setTarget(nearest);
      else aim(at);
    },
    /** A drag under way: the box follows the finger. Without `to` it turned into something else. */
    draw: (from: Point, to?: Point) => {
      const shown = to && area();
      setDrawing(shown ? spotAt(shown, from, to) : null);
    },
    drop: (from: Point, to: Point) => aim(from, Math.hypot(to.x - from.x, to.y - from.y) < MIN_BOX_PX ? undefined : to),
    /** What the viewer keeps in sight while the keyboard and the words take their room. */
    focus: target?.spot ?? null,
    marks: (
      <>
        {comments.map(({ number, spot }) => (number === target?.number ? null : <Mark key={number} spot={spot} number={number} />))}
        {drawing ? <Mark spot={drawing} /> : target ? <Mark spot={target.spot} number={target.number} /> : null}
      </>
    ),
    panel: host && subject ? (
      <div
        data-testid="comment-panel"
        // Drawn as a sheet, so its field stands one step above it as in one.
        className="shrink-0 rounded-t-[24px] bg-surface-1 px-4 pt-3 text-foreground [--card:var(--surface-2)] pb-[calc(max(env(safe-area-inset-bottom),var(--kb,0px))+0.75rem)]"
      >
        {target ? (
          <CommentEditor
            key={target.number ?? "new"}
            note={target.note}
            onCancel={() => setTarget(null)}
            onRemove={target.number === undefined ? undefined : () => { host.remove(target.number!); setTarget(null); }}
            onSave={async (note) => {
              const element = image.current;
              if (!element) return "The picture is no longer open.";
              const { spot, number } = target;
              const pixels = subject.exact ? { width: element.naturalWidth, height: element.naturalHeight } : undefined;
              let problem: string | null;
              try {
                problem = await host.save({ number, subject, note, place: { kind: "spot", spot, pixels } }, await readPictureBlob(element.src));
              } catch {
                problem = "Couldn’t read the picture. Close it and try again.";
              }
              if (!problem) {
                haptic("success");
                setTarget(null);
              }
              return problem;
            }}
          />
        ) : (
          <div className="flex min-h-11 items-center gap-3">
            <p className="min-w-0 flex-1 text-ui text-muted-foreground" aria-live="polite" data-testid="comment-hint">
              {comments.length
                ? `${comments.length} ${comments.length === 1 ? "comment" : "comments"}`
                : "Tap a spot, or drag a box"}
            </p>
            <Button type="button" variant="secondary" data-testid="comment-done" onClick={finish}>Done</Button>
          </div>
        )}
      </div>
    ) : null,
  };
}

/**
 * A mark on the picture on screen, like the one drawn on the copy that is
 * sent (`markShape`). It sits in a layer that is zoomed with the picture;
 * `--zoom` undoes that for the mark's size, not for its place.
 */
function Mark({ spot, number }: { spot: Spot; number?: number }) {
  const point = spot.width === 0 && spot.height === 0;
  const at = { left: `${spot.x * 100}%`, top: `${spot.y * 100}%` };
  return (
    <>
      <span
        data-testid="picture-mark"
        className={cn(
          "absolute border-red-500 shadow-[0_0_0_1.5px_white,inset_0_0_0_1.5px_white]",
          point ? "size-8 rounded-full border-[3px]" : "rounded-[2px] border-solid",
        )}
        style={point
          ? { ...at, transform: "translate(-50%, -50%) scale(calc(1 / var(--zoom, 1)))" }
          : { ...at, width: `${spot.width * 100}%`, height: `${spot.height * 100}%`, borderWidth: "calc(3px / var(--zoom, 1))" }}
      />
      {number === undefined ? null : (
        <span
          className="absolute flex size-6 items-center justify-center rounded-full bg-red-600 text-meta font-semibold text-white tabular-nums ring-2 ring-white"
          style={{ ...at, transform: `translate(-50%, -50%) scale(calc(1 / var(--zoom, 1)))${point ? " translate(20px, -20px)" : ""}` }}
        >
          {number}
        </span>
      )}
    </>
  );
}
