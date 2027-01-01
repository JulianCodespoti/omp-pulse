import { useCallback, useLayoutEffect, useMemo, useRef } from "react";

import type { AgentDraftProjection, DraftReference } from "../../domain/agent-draft-projection";
import { commentReference, commentWhere, markShape, nextCommentNumber, type ResultComment } from "../../domain/result-comment";
import type { AttachmentDraft } from "../../runtime/attachment-draft";
import { makeCommandId } from "../../runtime/offline-queue";
import { useProvideCommentHost, type CommentHost, type CommentInput } from "../comments/comment-host";
import { showToast } from "../Notices";
import { intakeFiles, MAX_IMAGES, processImageFile, type PaintOver } from "./image-intake";

/** Chats whose comments stay rows after the chat is left and opened again. */
const MAX_KEPT_DRAFTS = 4;
const kept = new Map<string, AgentDraftProjection>();
/**
 * The pictures without their marks, by the attachment drawn from them. A mark
 * can only be moved or taken off by drawing the picture and the others again.
 */
const originals = new Map<string, Blob>();
// "Clear offline data" means these copies too.
if (typeof window !== "undefined") window.addEventListener("app:drafts-cleared", () => { kept.clear(); originals.clear(); });

const commentsIn = (references: readonly DraftReference[] = []): ResultComment[] =>
  references.flatMap((reference) => (reference.excerpt === "comment" ? [reference.comment] : []));

/**
 * Remembers a draft's comments for when its chat is opened again. Only the
 * draft's text and photos are saved, so a look at another chat would come
 * back to every comment written out as a paragraph. Lasts as long as the page
 * does; after that the text stands on its own.
 */
export function keepComments(namespace: string, path: string | null, projection: AgentDraftProjection | null): void {
  if (path === null) return;
  const key = JSON.stringify([namespace, path]);
  const had = kept.delete(key);
  const has = commentsIn(projection?.references).length > 0;
  if (has) kept.set(key, projection!);
  if (!had && !has) return;
  if (kept.size > MAX_KEPT_DRAFTS) kept.delete(kept.keys().next().value!);
  const pictures = new Set([...kept.values()].flatMap((draft) => commentsIn(draft.references).map((comment) => comment.picture)));
  for (const picture of originals.keys()) if (!pictures.has(picture)) originals.delete(picture);
}

/** The caller still has to prove that the saved text is the one these comments are in (`validAgentDraftProjection`). */
export function keptComments(namespace: string, path: string | null): AgentDraftProjection | null {
  return kept.get(JSON.stringify([namespace, path])) ?? null;
}

const MARK = "#ef4444";

function paintMarks(comments: readonly ResultComment[]): PaintOver {
  return (context, width, height) => {
    for (const { number, place } of comments) {
      if (place.kind !== "spot") continue;
      const { line, ring, box, label } = markShape(place.spot, { width, height });
      // White under red: one of the two shows on any picture.
      for (const [colour, stroke] of [["#fff", line * 2], [MARK, line]] as const) {
        context.strokeStyle = colour;
        context.lineWidth = stroke;
        context.beginPath();
        if (ring) context.arc(ring.x, ring.y, ring.radius, 0, Math.PI * 2);
        if (box) context.rect(box.left, box.top, box.width, box.height);
        context.stroke();
      }
      context.beginPath();
      context.arc(label.x, label.y, label.radius, 0, Math.PI * 2);
      context.lineWidth = line;
      context.strokeStyle = "#fff";
      context.stroke();
      context.fillStyle = MARK;
      context.fill();
      context.fillStyle = "#fff";
      context.font = `600 ${Math.round(label.radius * (number > 9 ? 1 : 1.3))}px sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(String(number), label.x, label.y);
    }
  };
}

/** Makes the attachment `picture` show exactly these comments' marks; without any it goes. Resolves to a problem, or null. */
async function markPicture(owner: AttachmentDraft, picture: string, original: Blob, comments: readonly ResultComment[]): Promise<string | null> {
  if (!comments.length) {
    const index = owner.getSnapshot().images.findIndex((image) => image.recoveryId === picture);
    if (index >= 0) owner.removeImage(index);
    return null;
  }
  const file = new File([original], commentWhere(comments[0]!), { type: original.type || "image/png" });
  const paint = paintMarks(comments);
  const attached = () => owner.getSnapshot().images.some((image) => image.recoveryId === picture);
  if (attached()) {
    try {
      await owner.redrawImage(picture, () => processImageFile(file, paint));
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : "Couldn’t mark the picture. Try again.";
    }
  }
  let problem: string | undefined;
  await owner.addFiles([file], async (files, count) => {
    const { images, error } = await intakeFiles(files, count, paint);
    problem = error;
    return { images: images.map((image) => ({ ...image, recoveryId: picture })) };
  }, MAX_IMAGES);
  return attached() ? null : problem ?? "Couldn’t attach the picture. Try again.";
}

/**
 * The comments in this composer's draft. Each is a reference in the draft's
 * text and, for a place on a picture, a mark on an attached copy of it, so
 * sending, the size limits and the offline queue are the composer's own.
 * Comments on one picture share one copy.
 */
export function useResultComments({ session, allowed, references, getOwner, readText, put, drop, send, controller }: {
  session: string | null;
  /** A message can be sent to this chat, by this device. */
  allowed: boolean;
  references: readonly DraftReference[] | undefined;
  getOwner: () => AttachmentDraft;
  readText: () => string;
  /** Adds the reference to the draft, or changes the one with its identity; without one, says whether it could. Returns a problem, or null. */
  put: (reference?: DraftReference) => string | null;
  drop: (identity: string) => void;
  /** Sends what is in the draft. Stable, like the host it becomes part of. */
  send: CommentHost["send"];
  controller: CommentHost["controller"];
}): { comments: readonly ResultComment[]; save: CommentHost["save"]; remove: CommentHost["remove"] } {
  const comments = useMemo(() => commentsIn(references), [references]);
  // The viewers hold on to a host across an await; what is in the draft is read when it is needed.
  const latest = useRef(comments);
  useLayoutEffect(() => {
    latest.current = comments;
  }, [comments]);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const save = useCallback(async (input: CommentInput, original?: Blob): Promise<string | null> => {
    const owner = getOwner();
    const { loading, sending, cleanupPending } = owner.getSnapshot();
    if (loading || sending || cleanupPending) return "Wait for the message being sent, then try again.";
    const refused = put();
    if (refused) return refused;
    const { subject, place, note } = input;
    const comment: ResultComment = { subject, place, note, number: input.number ?? nextCommentNumber(readText()) };
    const before = latest.current.find((other) => other.number === comment.number);
    // Only its words changed: the mark stands.
    if (before?.place === place) return put(commentReference({ ...comment, picture: before.picture }));
    if (place.kind !== "spot") return put(commentReference(comment));
    const together = latest.current.filter((other) => other.picture !== undefined && other !== before && other.subject.key === subject.key);
    const picture = before?.picture ?? together[0]?.picture ?? `comment:${makeCommandId()}`;
    const source = original ?? originals.get(picture);
    // What a place on a page is, its elements say as well.
    if (!source && place.of?.kind === "page") return put(commentReference(comment));
    if (!source) return "The picture is no longer open. Open it again to comment on it.";
    const problem = await markPicture(owner, picture, source, [...together, comment]);
    if (problem) return problem;
    originals.set(picture, source);
    const left = mounted.current ? put(commentReference({ ...comment, picture })) : "The chat changed. Open it again and try again.";
    // A mark nothing in the message speaks of would only puzzle the agent.
    if (left) await markPicture(owner, picture, source, before ? [...together, before] : together);
    return left;
  }, [getOwner, put, readText]);

  const remove = useCallback((number: number) => {
    const comment = latest.current.find((item) => item.number === number);
    if (!comment) return;
    const owner = getOwner();
    const { picture } = comment;
    const original = picture === undefined ? undefined : originals.get(picture);
    const rest = latest.current.filter((other) => other.picture === picture && other !== comment);
    drop(commentReference(comment).identity);
    if (picture !== undefined && original) {
      void markPicture(owner, picture, original, rest).then((problem) => { if (problem) owner.setError(problem); });
    }
    showToast("Comment removed", "info", {
      label: "Undo",
      onClick: () => {
        // Its number may have gone to a comment made since.
        const taken = latest.current.some((other) => other.number === number);
        void save({ ...comment, number: taken ? undefined : number }, original).then((problem) => { if (problem) showToast(problem, "warn"); });
      },
    }, { kind: "undo", durationMs: 5000 });
  }, [drop, getOwner, save]);

  useProvideCommentHost(useMemo(
    () => (allowed && session ? { session, comments, save, remove, send, controller } : null),
    [allowed, session, comments, save, remove, send, controller],
  ));
  return { comments, save, remove };
}
