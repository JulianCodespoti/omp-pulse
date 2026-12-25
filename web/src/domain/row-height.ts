/** How tall a message is likely to be, before the browser has laid it out. */
import { JOB_REPORT, type UiMessage } from "./messages";

/** Replies longer than this, all but the newest, are folded to their first lines. */
export const REPLY_COLLAPSE = 1500;

const LINE_PX = 27;
const CODE_LINE_PX = 20;
const TABLE_ROW_PX = 44;
const BETWEEN_BLOCKS_PX = 16;
/** A letter of body text, the narrow ones and the spaces included. */
const LETTER_PX = 7.9;
/** The one line that a report or a group of steps is folded to. */
const FOLDED_PX = 52;
/** Six lines and the button that unfolds the rest. */
const PREVIEW_PX = 198;
/** Eight lines, the bubble around them and the button. */
const USER_MOST_PX = 256;
/** Past this it is taller than any screen, and how much taller changes nothing. */
const LETTERS_READ = 12_000;

/** How tall `text` is as Markdown, `width` pixels wide. */
function textHeight(text: string, width: number): number {
  const across = Math.max(16, Math.floor(width / LETTER_PX));
  const read = text.length > LETTERS_READ ? text.slice(0, LETTERS_READ) : text;
  let height = 0;
  let code = false;
  let gap = false;
  for (const line of read.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      code = !code;
      height += CODE_LINE_PX;
    } else if (code) height += CODE_LINE_PX;
    else if (line.trim() === "") gap = height > 0;
    else {
      height += (gap ? BETWEEN_BLOCKS_PX : 0) + (line.startsWith("|") ? TABLE_ROW_PX : Math.ceil(line.length / across) * LINE_PX);
      gap = false;
    }
  }
  return read.length < text.length ? height * (text.length / read.length) : height;
}

export interface RowShape {
  /** Its thoughts and calls are in the group of its turn. */
  hideWork: boolean;
  /** A long reply is folded to its first lines. */
  preview: boolean;
  /** Of the text. */
  width: number;
}

/**
 * The browser stands a message in with this until it comes near the screen (`contain-intrinsic-size`), and everything above the
 * reader moves by the difference when it is drawn. A note of one line used to be taken for 440 to 760 px: in the owner's own
 * chats the guess was off by 518 px in the middle, and a page that had landed was put right a frame later, 562 px in one case.
 */
export function rowHeight(message: UiMessage, { hideWork, preview, width }: RowShape): number {
  const { role, text, parts, customType } = message;
  if (role === "user") return Math.min(USER_MOST_PX, Math.round(textHeight(text, width * 0.85 - 32) + 20));
  // What a job of Director's found is shown whole, a little taller than its words for the buttons.
  if (customType === JOB_REPORT) return Math.round(textHeight(text, width) + 2 * LINE_PX);
  if (customType !== undefined) return FOLDED_PX;
  let height = preview && text.length > REPLY_COLLAPSE ? PREVIEW_PX : textHeight(text, width);
  let working = false;
  for (const { kind } of parts) {
    const work = kind === "tool" || kind === "thinking";
    // Calls and thoughts that follow each other share one line.
    if (kind === "async-notify" || (work && !working && !hideWork)) height += FOLDED_PX;
    working = work;
  }
  return Math.max(LINE_PX, Math.round(height));
}
