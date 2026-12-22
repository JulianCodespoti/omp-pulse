import type { UiMessage } from "../../domain/messages";
import { MAX_LONG_EDGE } from "../composer/image-intake";

export type Source = { id: string; text: string; images: string[]; missing: boolean };

/** Freeze only the local pixels the person could inspect in this exact reply.
 * Following an image URL again could fetch a different build or contact a third party. */
export function captureReply(message: UiMessage, anchor: HTMLElement | null): Source {
  const box = anchor?.isConnected && anchor.dataset.replyId === message.id ? anchor : null;
  const nodes = box?.querySelectorAll<HTMLImageElement>('[data-testid="image-open"] img') ?? [];
  const images: string[] = [];
  let size = 0;
  for (const img of nodes) {
    if (images.length === 6) break;
    if (!img.complete || !img.naturalWidth || !img.naturalHeight || !/^(blob:|data:image\/)/i.test(img.src)) continue;
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, MAX_LONG_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    try {
      const painter = canvas.getContext("2d");
      if (!painter) continue;
      painter.fillStyle = "#fff";
      painter.fillRect(0, 0, canvas.width, canvas.height);
      painter.drawImage(img, 0, 0, canvas.width, canvas.height);
      const src = canvas.toDataURL("image/jpeg", 0.86);
      if (!src.startsWith("data:image/jpeg;base64,") || src.length > 5 * 1024 * 1024) continue;
      if (size + src.length > 11 * 1024 * 1024) break;
      images.push(src);
      size += src.length;
    } catch {
      // A tainted or unloaded canvas is missing evidence, not a reason to
      // discard the other images or to attempt a different download.
      continue;
    } finally { canvas.width = 0; }
  }
  const expected = message.parts.filter(part => part.kind === "image").length;
  const text = message.text
    .replace(/!\[([^\]\n]*)\]\([^\n)]*\)/g, "[Image: $1]")
    .replace(/<img\s[^>]*>/gi, "[Image]")
    .replace(/data:image\/[^\s)]+/gi, "[Image]");
  return {
    id: message.id, text, images,
    missing: !!box?.querySelector('[data-testid="image-tile"]') || images.length < Math.max(nodes.length, expected)
      || (!images.length && text !== message.text),
  };
}
