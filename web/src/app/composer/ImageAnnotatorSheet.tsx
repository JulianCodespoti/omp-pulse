"use client";

import { ArrowUpRightIcon, CheckIcon, PencilIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { JSX, PointerEvent as ReactPointerEvent } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "../../platform/haptic";
import type { DraftAttachment } from "../../runtime/offline-queue";
import { BottomSheet, SheetFooter } from "../ui/Sheet";

type Tool = "pen" | "arrow";

interface Point {
  /** Normalized 0..1 coordinates against the image dimensions. */
  x: number;
  y: number;
}

interface Stroke {
  tool: Tool;
  color: string;
  points: Point[];
}

const COLORS = [
  { id: "red", value: "#ef4444", label: "Red" },
  { id: "yellow", value: "#facc15", label: "Yellow" },
  { id: "cyan", value: "#22d3ee", label: "Cyan" },
  { id: "white", value: "#ffffff", label: "White" },
] as const;

const MAX_EXPORT_SIDE = 1600;

function drawStroke(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  width: number,
  height: number,
): void {
  if (stroke.points.length === 0) return;
  const lineWidth = Math.max(3, Math.round(Math.min(width, height) * 0.009));
  ctx.save();
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (stroke.tool === "pen") {
    const first = stroke.points[0]!;
    ctx.beginPath();
    ctx.moveTo(first.x * width, first.y * height);
    if (stroke.points.length === 1) {
      ctx.arc(first.x * width, first.y * height, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      for (let i = 1; i < stroke.points.length; i++) {
        const pt = stroke.points[i]!;
        ctx.lineTo(pt.x * width, pt.y * height);
      }
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  // Arrow tool: crisp shaft + filled triangular arrowhead.
  const start = stroke.points[0]!;
  const end = stroke.points[stroke.points.length - 1]!;
  const x1 = start.x * width;
  const y1 = start.y * height;
  const x2 = end.x * width;
  const y2 = end.y * height;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 2) {
    ctx.restore();
    return;
  }
  const angle = Math.atan2(dy, dx);
  const headLen = Math.min(len * 0.45, Math.max(lineWidth * 4.2, 16));
  const shaftEndX = x2 - Math.cos(angle) * (headLen * 0.65);
  const shaftEndY = y2 - Math.sin(angle) * (headLen * 0.65);

  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(shaftEndX, shaftEndY);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(
    x2 - headLen * Math.cos(angle - Math.PI / 6),
    y2 - headLen * Math.sin(angle - Math.PI / 6),
  );
  ctx.lineTo(
    x2 - headLen * Math.cos(angle + Math.PI / 6),
    y2 - headLen * Math.sin(angle + Math.PI / 6),
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function ImageAnnotatorSheet({
  open,
  onOpenChange,
  image,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  image: DraftAttachment;
  onSave: (base64: string, mimeType: string) => void;
}): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [loadedSize, setLoadedSize] = useState<{ w: number; h: number } | null>(null);
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState<string>(COLORS[0].value);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<Stroke | null>(null);
  const activePointerRef = useRef<number | null>(null);

  // Reset strokes whenever a different attachment opens.
  useEffect(() => {
    setStrokes([]);
    setActiveStroke(null);
    setLoadedSize(null);
    if (!open) return;

    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      imgRef.current = img;
      setLoadedSize({
        w: img.naturalWidth || 800,
        h: img.naturalHeight || 600,
      });
    };
    img.src = image.previewUrl;
    return () => {
      cancelled = true;
    };
  }, [open, image.previewUrl]);

  // Repaint the preview canvas whenever image or strokes change.
  useEffect(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !loadedSize) return;

    const maxPreview = 1024;
    const scale = Math.min(1, maxPreview / Math.max(loadedSize.w, loadedSize.h));
    const cw = Math.max(1, Math.round(loadedSize.w * scale));
    const ch = Math.max(1, Math.round(loadedSize.h * scale));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(img, 0, 0, cw, ch);
    for (const s of strokes) {
      drawStroke(ctx, s, cw, ch);
    }
    if (activeStroke) {
      drawStroke(ctx, activeStroke, cw, ch);
    }
  }, [loadedSize, strokes, activeStroke]);

  const pointFromEvent = useCallback((e: ReactPointerEvent<HTMLCanvasElement>): Point | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    return { x, y };
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    e.stopPropagation();
    const pt = pointFromEvent(e);
    if (!pt) return;
    activePointerRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without capture support.
    }
    setActiveStroke({ tool, color, points: [pt] });
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerRef.current !== e.pointerId) return;
    e.stopPropagation();
    const pt = pointFromEvent(e);
    if (!pt) return;
    setActiveStroke((prev) => {
      if (!prev) return null;
      if (prev.tool === "arrow") {
        return { ...prev, points: [prev.points[0]!, pt] };
      }
      const last = prev.points[prev.points.length - 1];
      if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 0.0025) return prev;
      return { ...prev, points: [...prev.points, pt] };
    });
  };

  const finishStroke = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerRef.current !== e.pointerId) return;
    e.stopPropagation();
    activePointerRef.current = null;
    setActiveStroke((prev) => {
      if (prev && prev.points.length > 0) {
        setStrokes((all) => [...all, prev]);
      }
      return null;
    });
  };

  const handleSave = () => {
    const img = imgRef.current;
    if (!img || !loadedSize || strokes.length === 0) {
      onOpenChange(false);
      return;
    }
    const scale = Math.min(1, MAX_EXPORT_SIDE / Math.max(loadedSize.w, loadedSize.h));
    const outW = Math.max(1, Math.round(loadedSize.w * scale));
    const outH = Math.max(1, Math.round(loadedSize.h * scale));
    const offscreen = document.createElement("canvas");
    offscreen.width = outW;
    offscreen.height = outH;
    const ctx = offscreen.getContext("2d");
    if (!ctx) {
      onOpenChange(false);
      return;
    }
    ctx.drawImage(img, 0, 0, outW, outH);
    for (const s of strokes) {
      drawStroke(ctx, s, outW, outH);
    }
    const dataUrl = offscreen.toDataURL("image/jpeg", 0.9);
    const comma = dataUrl.indexOf(",");
    const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    haptic("light");
    onSave(base64, "image/jpeg");
    onOpenChange(false);
  };

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Mark up photo"
      description="Circle or point to what you want omp to focus on"
      testId="image-annotator-sheet"
      footer={
        <SheetFooter>
          <Button
            type="button"
            variant="secondary"
            className="flex-1"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            className="flex-1"
            data-testid="image-annotator-save"
            disabled={strokes.length === 0}
            onClick={handleSave}
          >
            <CheckIcon aria-hidden className="size-4" />
            Save markup
          </Button>
        </SheetFooter>
      }
    >
      <div className="flex flex-col gap-3 pb-2">
        {/* Toolbar: pen/arrow + 4 ink colours + undo/clear */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1 rounded-full border border-border-subtle bg-surface-2 p-1">
            <button
              type="button"
              aria-pressed={tool === "pen"}
              aria-label="Freehand pen"
              data-testid="annotator-tool-pen"
              onClick={() => {
                haptic("selection");
                setTool("pen");
              }}
              className={cn(
                "relative flex h-9 items-center gap-1.5 rounded-full px-3.5 text-meta font-medium transition-colors after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']",
                tool === "pen"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground active:bg-surface-3",
              )}
            >
              <PencilIcon aria-hidden className="size-3.5" />
              Draw
            </button>
            <button
              type="button"
              aria-pressed={tool === "arrow"}
              aria-label="Arrow pointer"
              data-testid="annotator-tool-arrow"
              onClick={() => {
                haptic("selection");
                setTool("arrow");
              }}
              className={cn(
                "relative flex h-9 items-center gap-1.5 rounded-full px-3.5 text-meta font-medium transition-colors after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']",
                tool === "arrow"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground active:bg-surface-3",
              )}
            >
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
              Arrow
            </button>
          </div>

          <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Ink colour">
            {COLORS.map((swatch) => {
              const selected = color === swatch.value;
              return (
                <button
                  key={swatch.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={swatch.label}
                  onClick={() => {
                    haptic("selection");
                    setColor(swatch.value);
                  }}
                  className={cn(
                    "relative grid size-9 place-items-center rounded-full border transition-transform after:absolute after:-inset-1 after:content-[''] active:scale-95",
                    selected ? "border-foreground ring-2 ring-ring" : "border-border-subtle",
                  )}
                >
                  <span
                    className="size-5 rounded-full"
                    style={{ backgroundColor: swatch.value }}
                  />
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Undo last stroke"
              data-testid="annotator-undo"
              disabled={strokes.length === 0}
              onClick={() => {
                haptic("selection");
                setStrokes((all) => all.slice(0, -1));
              }}
            >
              <Undo2Icon aria-hidden className="size-4" />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Clear markup"
              data-testid="annotator-clear"
              disabled={strokes.length === 0}
              onClick={() => {
                haptic("selection");
                setStrokes([]);
              }}
            >
              <Trash2Icon aria-hidden className="size-4" />
            </Button>
          </div>
        </div>

        {/* Canvas surface: stopPropagation + touch-none so drawing never triggers sheet drag */}
        <div
          className="flex max-h-[54dvh] items-center justify-center overflow-hidden rounded-xl border border-hairline bg-black/80 p-1"
          onTouchStart={(e) => e.stopPropagation()}
          onTouchMove={(e) => e.stopPropagation()}
        >
          <canvas
            ref={canvasRef}
            data-testid="image-annotator-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
            className="max-h-[52dvh] max-w-full touch-none select-none rounded-lg object-contain"
          />
        </div>
      </div>
    </BottomSheet>
  );
}
