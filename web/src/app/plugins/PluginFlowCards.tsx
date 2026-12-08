"use client";

import { memo, useMemo, useState } from "react";
import type { JSX } from "react";

import { landedEdits, type UiMessage } from "@/domain/messages";

import type { PluginRenderContext } from "../../domain/plugins";
import { ToolDetail } from "../parts/ToolSheet";
import { WorkToolStepRow } from "../parts/WorkFold";
import { toolAccessOf, workCategoryOf, type WorkToolStep } from "../parts/work-fold";
import type { ToolUiPart } from "../parts/tools/describe";
import { PluginCard, ToolCardsSuppressed, usePluginClaims, usePluginDeclares } from "./PluginCard";
import { usePluginKey } from "./use-plugin-host";

/**
 * One claimed call in the chat flow: its stock row (the truth about what ran, which a card can
 * add to but never replace), the plugin's card under it, and inline tool detail on tap.
 */
const FlowCall = memo(function FlowCall({ part, live, sessionPath }: { part: ToolUiPart; live: boolean; sessionPath?: string | null }): JSX.Element | null {
  const claimed = usePluginClaims("transcript.tool", part.name);
  const [open, setOpen] = useState(false);
  const state = part.state === "ok" ? "done" : part.state === "running" && !live ? "done" : part.state;
  const output = part.output ?? "";
  const context = useMemo<PluginRenderContext | null>(
    () => claimed ? { session: null, call: { id: part.callId, name: part.name, args: part.args, output, state, truncated: false } } : null,
    [claimed, part.callId, part.name, part.args, output, state],
  );
  const { views, onAction } = usePluginKey("transcript.tool", claimed ? part.callId : null, context);
  const entry = claimed ? views[0] : undefined;
  const step = useMemo<WorkToolStep>(() => {
    const landed = landedEdits(part);
    let added = 0;
    let removed = 0;
    for (const edit of landed) {
      added += edit.added;
      removed += edit.removed;
    }
    return {
      kind: "tool",
      key: part.callId,
      part,
      messageId: "",
      category: workCategoryOf(part),
      access: toolAccessOf(part),
      diffStat: added > 0 || removed > 0 ? { added, removed } : null,
      tookMs:
        part.startedAt !== undefined && part.endedAt !== undefined && part.endedAt > part.startedAt
          ? part.endedAt - part.startedAt
          : undefined,
    };
  }, [part]);
  if (!entry) return null;
  return (
    <div className="flex min-w-0 flex-col" data-testid="plugin-flow-call">
      <ToolCardsSuppressed.Provider value>
        <WorkToolStepRow
          step={step}
          open={false}
          onToggle={() => setOpen((v) => !v)}
          live={live}
          sessionPath={sessionPath}
          shimmer={false}
        />
      </ToolCardsSuppressed.Provider>
      <PluginCard
        pluginName={entry.pluginName}
        view={entry.view}
        onAction={(action, item) => onAction(entry.pluginId, action, item)}
        testId="plugin-tool-card"
        dataAttrs={{ "data-plugin": entry.pluginId, "data-call": part.callId }}
        onShowOriginal={() => setOpen((v) => !v)}
      />
      {open ? (
        <div className="disclosure ml-1.5 mt-1.5 min-w-0 border-l border-hairline pb-2 pl-4" data-testid="work-step-detail">
          <ToolDetail part={part} sessionPath={sessionPath} live={live} />
        </div>
      ) : null}
    </div>
  );
});

function ClaimedCards({ messages, live, sessionPath }: { messages: readonly UiMessage[]; live: boolean; sessionPath?: string | null }): JSX.Element {
  const parts = useMemo(() => messages.flatMap((message) => message.parts.filter((part): part is ToolUiPart => part.kind === "tool")), [messages]);
  return <>{parts.map((part) => <FlowCall key={part.callId} part={part} live={live} sessionPath={sessionPath} />)}</>;
}

/**
 * Plugin cards for the claimed calls of work the chat folds into a group, drawn
 * in the chat flow right beside that group so a card is visible without opening
 * anything. With no enabled `transcript.tool` plugin this is one boolean read.
 */
export function PluginFlowCards({ messages, live, sessionPath }: { messages: readonly UiMessage[]; live: boolean; sessionPath?: string | null }): JSX.Element | null {
  const declared = usePluginDeclares("transcript.tool");
  return declared ? <ClaimedCards messages={messages} live={live} sessionPath={sessionPath} /> : null;
}
