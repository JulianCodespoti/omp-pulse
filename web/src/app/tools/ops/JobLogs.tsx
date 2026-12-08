import { useCallback, useState } from "react";

import { CopyButton } from "@/app/parts/CopyButton";
import { Notice } from "@/app/ui/Notice";
import { ChoiceChip } from "@/app/ui/SelectRow";
import { Button } from "@/components/ui/button";
import { readOmpJobLogs } from "@/runtime/omp-admin";
import type { DaemonApi } from "@/runtime/rpc-client";
import { opsErrorText, useOpsRead } from "./requests";

const TAIL_OPTIONS = [50, 100, 200, 500, 1_000].map((limit) => ({
  value: String(limit),
  label: `${limit} lines`,
}));

type LogTarget = { api: DaemonApi; cwd: string; id: string };

export function JobLogs({ target, label }: { target: LogTarget; label: string }) {
  const [lines, setLines] = useState(200);
  return (
    <section aria-label={`Logs for ${label}`} className="space-y-2 pb-3">
      <div className="flex flex-wrap items-center gap-2 text-meta text-muted-foreground">
        <span>Log tail</span>
        <ChoiceChip
          ariaLabel="Log tail length"
          testId="job-logs-tail"
          optionTestIdPrefix="job-logs-tail"
          value={String(lines)}
          options={TAIL_OPTIONS}
          onChange={(next) => setLines(Number(next))}
        />
      </div>
      <LogTail key={lines} {...target} lines={lines} />
    </section>
  );
}

function LogTail({ api, id, cwd, lines }: LogTarget & { lines: number }) {
  const load = useCallback(async (signal: AbortSignal) => (await readOmpJobLogs(api, id, cwd, lines, signal)).lines, [api, id, cwd, lines]);
  const { state, refreshing, refresh } = useOpsRead(load);
  const text = state.kind === "ready" && state.value.length > 0 ? state.value.join("\n") : null;
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button type="button" size="sm" variant="secondary" disabled={state.kind === "loading" || refreshing} onClick={refresh}>
          {refreshing ? "Refreshing logs…" : "Refresh logs"}
        </Button>
        {text !== null ? <CopyButton text={text} label="Copy logs" showLabel /> : null}
      </div>
      {state.kind === "loading" ? <p role="status" className="text-meta text-muted-foreground">Loading logs…</p>
        : state.kind === "failed" ? <Notice tone="danger" title="Couldn’t read the logs">{opsErrorText(state.error)}</Notice>
          : text === null ? <p className="text-meta text-muted-foreground">No log output yet.</p>
            : <pre tabIndex={0} aria-label="Log output" className="max-h-56 overflow-auto whitespace-pre-wrap rounded-xl bg-surface-2 p-3 font-mono text-meta [overflow-wrap:anywhere]">{text}</pre>}
    </>
  );
}
