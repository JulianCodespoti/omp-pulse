import { createContext, useLayoutEffect, useSyncExternalStore } from "react";

import type { CommentSubject, ResultComment } from "@/domain/result-comment";
import type { OmpSessionController } from "@/runtime/omp-session-controller";

/** A comment as a viewer hands it over; the draft gives a new one its number. */
export type CommentInput = Omit<ResultComment, "number" | "picture"> & { number?: number };

/**
 * The open chat's draft, as the viewers see it. A file or a picture opens from
 * the transcript, from the workspace panel (which App mounts, outside the
 * chat) or from another file, but its comments always belong to the message
 * being written in the chat it came from. The composer publishes this while a
 * message can be sent from here, so a chat this device may only watch offers
 * no comments at all.
 */
export interface CommentHost {
  session: string;
  /** The comments in the draft, in the order they were added. */
  comments: readonly ResultComment[];
  /** Adds a comment, or changes the one with its number. `picture` is what a spot is marked on. Resolves to a problem, or null. */
  save: (comment: CommentInput, picture?: Blob) => Promise<string | null>;
  remove: (number: number) => void;
  /**
   * Sends the comments now, from where they were made. Words still being
   * written in the composer stay there. Resolves to a problem, or null once
   * the message is on its way.
   */
  send: () => Promise<string | null>;
  /** What the chat is doing, for a viewer that stays open after it has sent. */
  controller?: OmpSessionController;
}

let current: CommentHost | null = null;
const listeners = new Set<() => void>();

function publish(next: CommentHost | null): void {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The draft that comments on something opened from `session` go to, or null where nothing can be sent. */
export function useCommentHost(session: string | null | undefined): CommentHost | null {
  const read = () => (current?.session === session ? current : null);
  return useSyncExternalStore(subscribe, read, read);
}

/** The composer calls this once; pass a stable (memoised) host, or null while nothing can be sent. */
export function useProvideCommentHost(host: CommentHost | null): void {
  useLayoutEffect(() => {
    if (!host) return;
    publish(host);
    return () => {
      // A newer chat may already have replaced this one.
      if (current === host) publish(null);
    };
  }, [host]);
}

/** The file being read, for the viewers inside it. */
export const FileSubject = createContext<CommentSubject | null>(null);
