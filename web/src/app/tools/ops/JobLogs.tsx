import { RefreshCwIcon } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";

import { CopyButton } from "@/app/parts/CopyButton";
import { IconAction } from "@/app/ui/IconAction";
import { Notice } from "@/app/ui/Notice";
import { ChoiceChip } from "@/app/ui/SelectRow";
import { SheetLoading } from "@/app/ui/Sheet";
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
    <section aria-label={`Logs for ${label}`}>
      <LogTail
        key={lines}
        {...target}
        lines={lines}
        length={
          <ChoiceChip
            ariaLabel="Log length"
            testId="job-logs-tail"
            optionTestIdPrefix="job-logs-tail"
            value={String(lines)}
            options={TAIL_OPTIONS}
            onChange={(next) => setLines(Number(next))}
          />
        }
      />
    </section>
  );
}

function LogTail({ api, id, cwd, lines, length }: LogTarget & { lines: number; length: ReactNode }) {
  const load = useCallback(async (signal: AbortSignal) => (await readOmpJobLogs(api, id, cwd, lines, signal)).lines, [api, id, cwd, lines]);
  const { state, refreshing, refresh } = useOpsRead(load);
  const text = state.kind === "ready" && state.value.length > 0 ? state.value.join("\n") : null;
  return (
    <>
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1">{length}</span>
        {text !== null ? <CopyButton text={text} label="Copy logs" /> : null}
        <IconAction Icon={RefreshCwIcon} label="Refresh logs" disabled={state.kind === "loading" || refreshing} aria-busy={refreshing} onClick={refresh} />
      </div>
      {state.kind === "loading" ? <SheetLoading label="Loading logs" />
        : state.kind === "failed" ? <Notice tone="danger" title="Couldn’t read the logs">{opsErrorText(state.error)}</Notice>
          : text === null ? <p className="py-2 text-meta text-tertiary">No output yet</p>
            : <pre tabIndex={0} aria-label="Log output" className="max-h-56 overflow-auto whitespace-pre-wrap py-2 font-mono text-code text-muted-foreground [overflow-wrap:anywhere]">{text}</pre>}
    </>
  );
}
