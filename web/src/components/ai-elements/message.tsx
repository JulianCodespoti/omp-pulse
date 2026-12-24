"use client";
// Derived from Vercel AI Elements (Apache-2.0, Copyright 2023 Vercel, Inc.); modified for omp-pulse. See NOTICE in this directory.

import { cn } from "@/lib/utils";
import { MagicKeywordText } from "@/app/parts/MagicKeywordText";
import { Markdown } from "@/components/markdown";
import type { UIMessage } from "ai";
import type { HTMLAttributes } from "react";
import { memo } from "react";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full flex-col gap-2",
      from === "user" ? "is-user ml-auto max-w-[85%] justify-end" : "is-assistant max-w-full",
      className,
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div
    data-message-box
    className={cn(
      // Only the bubble clips what it holds. Chromium holds the text still when something above it in the same clipped box
      // changes size, and reports it as having jumped. The scroller keeps a reply from being wider than the screen.
      "flex w-fit min-w-0 max-w-full flex-col gap-2 group-[.is-user]:overflow-hidden",
      // Neutral: the user's words are content, not an action, so the bubble
      // spends no accent. Right-aligned with Tern's 18px/6px tail geometry.
      // Code and paths step up one surface so they stay visible on the bubble.
      "group-[.is-user]:ml-auto group-[.is-user]:rounded-[calc(1.125rem*var(--radius-scale,1))] group-[.is-user]:rounded-br-[calc(0.375rem*var(--radius-scale,1))] group-[.is-user]:bg-user-bubble group-[.is-user]:px-4 group-[.is-user]:py-2.5 group-[.is-user]:text-body group-[.is-user]:text-foreground group-[.is-user]:ring-1 group-[.is-user]:ring-inset group-[.is-user]:ring-border-subtle group-[.is-user]:[&_code]:!bg-foreground/12 group-[.is-user]:[&_[data-testid=path-chip]]:!bg-foreground/12",
      "group-[.is-assistant]:text-foreground",
      className,
    )}
    {...props}
  >
    {children}
  </div>
);

export type MessageResponseProps = {
  children?: string;
  className?: string;
  isAnimating?: boolean;
  progressive?: boolean;
  eager?: boolean;
  readableTables?: boolean;
  onOpenPath?: (path: string) => void;
};

// Most saved messages are a single paragraph. Only skip the rich parser
// for a conservative subset: no indentation, list markers, entities, paths,
// GFM autolinks or formatting. A live row always keeps its streaming buffer.
export function simpleParagraph(text: string): boolean {
  return /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .,!?;:'’“”()—–-]*$/u.test(text)
    && !/^\d+[.)]/.test(text) && !/www\./i.test(text);
}

export const MessageResponse = memo(
  ({ className, children, isAnimating, progressive, eager, readableTables, onOpenPath }: MessageResponseProps) => {
    // The reading measure for wide screens; the type scale is PROSE (app/parts/prose.ts).
    const measure = cn("size-full max-w-[68ch]", className);
    if (!isAnimating && children && simpleParagraph(children)) {
      return (
        <div data-static-paragraph="" className={cn("md-body min-w-0", measure)}>
          <p><MagicKeywordText text={children} sourceStart={0} /></p>
        </div>
      );
    }
    return (
      <Markdown
        className={measure}
        isAnimating={isAnimating}
        progressive={progressive}
        eager={eager}
        readableTables={readableTables}
        onOpenPath={onOpenPath}
      >
        {children ?? ""}
      </Markdown>
    );
  },
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    prevProps.isAnimating === nextProps.isAnimating &&
    prevProps.progressive === nextProps.progressive &&
    prevProps.eager === nextProps.eager &&
    prevProps.readableTables === nextProps.readableTables &&
    prevProps.onOpenPath === nextProps.onOpenPath,
);

MessageResponse.displayName = "MessageResponse";
