/** The model, the context window and the spend of the open chat, as its header, its Usage sheet and the model picker show them. */
import { useMemo } from "react";

import { formatCost } from "../../domain/usage-meter";
import { selectContextPercent, selectContextTokens, selectSessionCost, type OmpStoreApi } from "../../runtime/omp-store";
import { getCtxPercent } from "../session-format";
import { rowUsage } from "../sessions/RowUsage";
import { modelChipLabel } from "../sessions/thinking-levels";
import { useStoreSlice, type OpenChat } from "./open-chat";

export type ContextFigures = ReturnType<typeof useContextFigures>;

export function useContextFigures(store: OmpStoreApi, summary: OpenChat["summary"]) {
  const sessionModel = useStoreSlice(store, (state) => state.sessionModel, Object.is);
  const contextPercent = useStoreSlice(store, selectContextPercent, Object.is);
  const contextTokens = useStoreSlice(store, selectContextTokens, (a, b) => a?.used === b?.used && a?.window === b?.window);
  // Whole-session spend (row tally + turns after it), formatted once here.
  const sessionCost = useStoreSlice(store, (state) => formatCost(selectSessionCost(state)), Object.is);
  // The sheet shows the derived figure when the live one is not reported.
  const pickerModelHint = useMemo(
    () => (sessionModel || contextPercent !== undefined ? { ...sessionModel, ctxPercent: sessionModel?.ctxPercent ?? contextPercent } : sessionModel),
    [sessionModel, contextPercent],
  );

  const headerModelLabel = useMemo(() => {
    // The held state names the model first; the listing row covers a cold open.
    const model = sessionModel?.model ?? (typeof summary?.model === "string" ? summary.model : null);
    const level = sessionModel?.thinkingLevel;
    return model ? modelChipLabel(model, level && level !== "inherit" ? level : sessionModel?.effectiveThinkingLevel) : "";
  }, [sessionModel, summary]);
  const headerContextPercent = contextPercent ?? (summary ? getCtxPercent(summary) : null);
  const headerContextTokens = contextTokens?.used ?? (summary ? rowUsage(summary)?.usedTokens : undefined);
  const headerContextWindow = contextTokens?.window ?? (summary ? rowUsage(summary)?.windowTokens : undefined);
  return {
    sessionModel,
    cost: sessionCost,
    pickerHint: pickerModelHint,
    modelLabel: headerModelLabel,
    percent: headerContextPercent,
    tokens: headerContextTokens,
    window: headerContextWindow,
  };
}
