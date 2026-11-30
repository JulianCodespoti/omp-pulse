"use client";

import { useEffect, useState } from "react";
import { BottomSheet } from "@/app/ui/Sheet";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi } from "@/runtime/rpc-client";

import { spokenDuration } from "./duration";
import { ImagePart } from "./ImagePart";
import { BashTool } from "./tools/BashTool";
import { FileTool } from "./tools/FileTool";
import { GenericTool } from "./tools/GenericTool";
import { DetailNote } from "./tools/OutputBlock";
import { SearchTool } from "./tools/SearchTool";
import { filePathFromArgs, toolFace, toolKind, type ToolUiPart } from "./tools/describe";

// Bounded LRU of hydrated full tool outputs so re-opening a chip costs 0 ms.
const MAX_HYDRATED = 48;
const hydratedOutputs = new Map<string, string>();

function rememberHydrated(key: string, output: string): void {
  hydratedOutputs.delete(key);
  hydratedOutputs.set(key, output);
  if (hydratedOutputs.size > MAX_HYDRATED) {
    const oldest = hydratedOutputs.keys().next().value;
    if (oldest !== undefined) hydratedOutputs.delete(oldest);
  }
}

/**
 * Hydrate full tool output on demand when `/api/history` shipped a 2 KB preview.
 * Returns the hydrated part (or the instant preview while loading / offline).
 */
function useHydratedToolPart(part: ToolUiPart, sessionPath: string | null | undefined): { part: ToolUiPart; loading: boolean } {
  const key = part.outputTruncated && sessionPath ? `${sessionPath}\0${part.callId}` : null;
  const cached = key ? hydratedOutputs.get(key) : undefined;
  const [loaded, setLoaded] = useState<{ key: string; output: string } | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!key || cached !== undefined || !sessionPath) {
      setLoading(false);
      return;
    }
    if (typeof fetch !== "function") return;
    const controller = new AbortController();
    setLoading(true);
    const api = new DaemonApi(readPairingToken() ?? "");
    void api
      .getToolOutput(sessionPath, part.callId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data && typeof data.output === "string") {
          rememberHydrated(key, data.output);
          setLoaded({ key, output: data.output });
        }
      })
      .catch(() => {
        // Offline or unreachable: keep the instant preview cleanly.
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [key, cached, sessionPath, part.callId]);

  const hydrated = cached ?? (loaded && loaded.key === key ? loaded.output : undefined);
  if (hydrated !== undefined) {
    return { part: { ...part, output: hydrated, outputTruncated: false }, loading: false };
  }
  return { part, loading };
}

/**
 * A call without a result is only RUNNING while its turn is live; once the
 * turn is over (aborted, killed session, crashed child) no result is coming,
 * and a shimmering "Running" there was the most visible lie in the transcript.
 */
export function callState(part: ToolUiPart, live: boolean, resultUnknown: boolean) {
  const interrupted = part.state === "running" && !live && !resultUnknown;
  const state = part.state === "running" && (interrupted || resultUnknown) ? ("ok" as const) : part.state;
  return { interrupted, state };
}

/** Everything one call did: command, arguments, output or diff, duration, exit. */
export function ToolDetail({ part: rawPart, sessionPath, live, resultUnknown = false, images = true }: {
  part: ToolUiPart;
  sessionPath?: string | null;
  live: boolean;
  resultUnknown?: boolean;
  /** Off where the caller already shows the call's photos. */
  images?: boolean;
}) {
  const { part, loading } = useHydratedToolPart(rawPart, sessionPath);
  const { interrupted, state } = callState(part, live, resultUnknown);
  const took = state !== "running" && !interrupted && part.startedAt !== undefined && part.endedAt !== undefined
    ? spokenDuration(part.endedAt - part.startedAt)
    : null;
  const kind = toolKind(part.name);
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="tool-detail">
      {interrupted ? <DetailNote>Stopped before it finished.</DetailNote> : null}
      {resultUnknown && part.state === "running" ? <DetailNote>This transcript has no result for this call.</DetailNote> : null}
      {kind === "bash" ? (
        <BashTool part={part} sessionPath={sessionPath} live={live && !resultUnknown} />
      ) : kind === "file" ? (
        <FileTool part={part} />
      ) : kind === "search" ? (
        <SearchTool part={part} />
      ) : (
        <GenericTool part={part} />
      )}
      {loading ? <DetailNote>Loading full output…</DetailNote> : null}
      {took ? <DetailNote>Took {took}</DetailNote> : null}
      {images ? part.images?.map((image, index) => (
        <ImagePart key={`${part.callId}:${index}`} src={image.src} mimeType={image.mimeType} />
      )) : null}
    </div>
  );
}

/** A tapped call's detail: the one place a tool's output, arguments and diff are read in full. */
export function ToolSheet({ open, onOpenChange, part, live, sessionPath, resultUnknown = false }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  part: ToolUiPart;
  live: boolean;
  sessionPath?: string | null;
  resultUnknown?: boolean;
}) {
  const { state } = callState(part, live, resultUnknown);
  const face = toolFace(part, state !== part.state);
  const title = `${face.label}${face.target ? ` · ${face.target}` : ""}`;
  const path = toolKind(part.name) === "file" ? filePathFromArgs(part.args) : "";
  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={title.length > 80 ? `${title.slice(0, 79)}…` : title}
      description={path || undefined}
      testId="tool-sheet"
    >
      <ToolDetail part={part} sessionPath={sessionPath} live={live} resultUnknown={resultUnknown} />
    </BottomSheet>
  );
}
