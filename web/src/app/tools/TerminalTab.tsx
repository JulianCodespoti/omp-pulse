import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { ArrowUpIcon, CheckCircle2Icon, HistoryIcon, SquareIcon, SquareTerminalIcon } from "lucide-react";

import { Chip } from "@/app/ui/Chip";
import { EmptyState } from "@/app/ui/EmptyState";
import { Notice } from "@/app/ui/Notice";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { Row, RowGroup, RowTile } from "@/app/ui/Row";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { getDraftNamespace } from "@/app/composer/use-draft";
import { readTerminalHistory, rememberCommand } from "@/runtime/terminal-history";
import { commandPending, startCommand, stopCommand, STOPPED_WAITING, watchCommand } from "@/runtime/terminal-run";
import { useStoreValue } from "@/app/store-hooks";
import { StatusDot, type StatusTone } from "@/app/ui/Status";
import type { ConnectionState, OmpStoreApi } from "@/runtime/omp-store";
import { isOwnershipError } from "@/runtime/rpc-client";
import { consumeTerminalRequest, rejectTerminalRequest, useTerminalRequest, useWorkspaceHost } from "./workspace-host";
import { CARD_FORM, CARD_INPUT } from "./card-field";

export { appendLiveOutput } from "@/runtime/terminal-run";

const CONNECTION_LINE: Record<ConnectionState, { tone: StatusTone; text: string }> = {
  open: { tone: "success", text: "Connected to your computer" },
  connecting: { tone: "warning", text: "Connecting…" },
  reconnecting: { tone: "warning", text: "Reconnecting…" },
  offline: { tone: "danger", text: "Offline. Commands can’t run" },
  error: { tone: "danger", text: "Connection problem. Commands can’t run" },
  closed: { tone: "danger", text: "Not connected. Commands can’t run" },
};

/** One quiet line saying when a command cannot reach the computer. Hidden while connected. */
function ConnectionLine({ store }: { store: OmpStoreApi }): JSX.Element | null {
  const state = useStoreValue(store, (s) => s.connection);
  if (state === "open") return null;
  const line = CONNECTION_LINE[state];
  return (
    <p data-testid="terminal-connection" data-state={state} role="status" className="flex items-center gap-2 text-meta text-muted-foreground">
      <StatusDot tone={line.tone} />
      {line.text}
    </p>
  );
}

type BashEntry = {
  command: string;
  output: string;
  exitCode: number;
  truncated: boolean;
  cancelled: boolean;
  /** `!!cmd`: omp keeps this run out of the conversation's context. */
  excluded: boolean;
};

type TerminalProps = { sessionPath: string; active: boolean };

/** Runs a shell command in the session folder, without asking the agent. */
export function TerminalTab(props: TerminalProps): JSX.Element {
  const namespace = getDraftNamespace();
  return <SessionTerminal key={`${namespace}:${props.sessionPath}`} {...props} namespace={namespace} />;
}

function SessionTerminal({ sessionPath, active, namespace }: TerminalProps & { namespace: string }): JSX.Element {
  const key = `${namespace}:${sessionPath}`;
  const [command, setCommand] = useState("");
  const [history, setHistory] = useState<string[]>(() => readTerminalHistory(namespace));
  const [exclude, setExclude] = useState(false);
  const recall = useRef<{ index: number; draft: string } | null>(null);
  const [output, setOutput] = useState<BashEntry | null>(null);
  const [runningCommand, setRunningCommand] = useState("");
  const running = Boolean(runningCommand);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [isOwned, setIsOwned] = useState(false);
  // Output of the running command so far; the reply's output replaces it.
  const [live, setLive] = useState("");
  const liveView = useRef<HTMLPreElement | null>(null);
  const liveFollow = useRef(true);
  const host = useWorkspaceHost();
  const runRequest = useTerminalRequest();
  const seenIds = useRef<Set<string>>(new Set());
  const commandRef = useRef(command);
  commandRef.current = command;
  const updateCommand = useCallback((value: string) => {
    recall.current = null;
    commandRef.current = value;
    setCommand(value);
  }, []);

  useLayoutEffect(() => {
    if (active) setHistory(readTerminalHistory(namespace));
  }, [active, namespace]);

  useLayoutEffect(() => {
    let joining = true;
    const detach = watchCommand(key, {
      progress(run) {
        if (joining) {
          updateCommand(run.submitted);
          setExclude(run.excluded);
        }
        setRunningCommand(run.submitted.trim());
        setStopping(run.stopping);
        setLive(run.live);
      },
      finished({ submitted, excluded }, outcome) {
        setRunningCommand("");
        setStopping(false);
        setLive("");
        if (namespace !== getDraftNamespace()) return;
        if ("error" in outcome) {
          if (joining) updateCommand(submitted);
          setIsOwned(isOwnershipError(outcome.error));
          setError(outcome.error);
          return;
        }
        const { id, result } = outcome.reply;
        if (id && seenIds.current.has(id)) return;
        if (id) seenIds.current.add(id);
        if (seenIds.current.size > 50) seenIds.current = new Set(Array.from(seenIds.current).slice(-20));
        const cmd = submitted.trim();
        setOutput({
          command: cmd,
          output: result?.output ?? "",
          exitCode: typeof result?.exitCode === "number" ? result.exitCode : 0,
          truncated: Boolean(result?.truncated),
          cancelled: Boolean(result?.cancelled),
          excluded,
        });
        if (!excluded && !joining) setHistory(rememberCommand(namespace, cmd));
        if (commandRef.current === submitted) updateCommand("");
      },
      clear() {
        updateCommand("");
        setHistory([]);
        setOutput(null);
        setError(null);
        setIsOwned(false);
        setRunningCommand("");
        setLive("");
        setStopping(false);
        setExclude(false);
        seenIds.current.clear();
      },
    });
    joining = false;
    return detach;
  }, [key, namespace, updateCommand]);

  // Follow new output unless the reader scrolled up to read earlier lines.
  useLayoutEffect(() => {
    const el = liveView.current;
    if (el && liveFollow.current) el.scrollTop = el.scrollHeight;
  }, [live]);

  const subscribe = host?.controller.onBashOutput;
  const handleRun = useCallback((excluded = false) => {
    const submitted = commandRef.current;
    if (!submitted.trim() || commandPending(key) || isOwned) return;
    liveFollow.current = true;
    setError(null);
    setOutput(null);
    void startCommand(key, sessionPath, { submitted, excluded }, subscribe);
  }, [key, sessionPath, isOwned, subscribe]);

  // A composer `!cmd` runs once per request, exactly as if typed here and Run
  // tapped. The run starts from a task, not the effect itself: a remount during
  // mount (StrictMode, a lazy chunk resolving) re-runs the session reset above,
  // which would orphan a run already in flight, and re-sending would run the
  // command twice.
  useEffect(() => {
    if (!runRequest) return;
    if (runRequest.sessionPath !== sessionPath || !runRequest.isCurrent()) {
      rejectTerminalRequest("The conversation changed before the command started.", runRequest.id);
      return;
    }
    const timer = window.setTimeout(() => {
      if (!runRequest.isCurrent() || !active) {
        rejectTerminalRequest("The conversation changed before the command started.", runRequest.id);
        return;
      }
      if (commandPending(key) || isOwned) {
        rejectTerminalRequest(isOwned
          ? "This conversation cannot run terminal commands here."
          : "A terminal command is already running. Your command is still in the composer.", runRequest.id);
        return;
      }
      if (!consumeTerminalRequest(runRequest.id)) return;
      updateCommand(runRequest.command);
      setExclude(runRequest.excludeFromContext);
      void handleRun(runRequest.excludeFromContext);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [runRequest, sessionPath, active, isOwned, handleRun, updateCommand, key]);

  // The command whose output is shown already heads that output.
  const recent = history.filter((h) => h !== output?.command).slice(0, 8);
  const failed = output !== null && (output.exitCode !== 0 || output.cancelled);

  return (
    <div data-testid="terminal-tab" className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-4 pt-3">
        <div className={CARD_FORM}>
          <Input
            value={command}
            onChange={(e) => updateCommand(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (!e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
                const previous = recall.current ?? { index: -1, draft: commandRef.current };
                const index = previous.index + (e.key === "ArrowUp" ? 1 : -1);
                if (index < -1 || index >= history.length) return;
                e.preventDefault();
                updateCommand(index === -1 ? previous.draft : history[index]);
                if (index >= 0) recall.current = { ...previous, index };
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!e.repeat && !running && command.trim() && !isOwned) void handleRun(exclude);
              }
            }}
            placeholder="Run a command"
            aria-label="Command"
            className={cn(CARD_INPUT, "font-mono placeholder:font-sans")}
            disabled={running || isOwned}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
          />
          {running ? (
            <Button variant="secondary" size="icon" onClick={() => void stopCommand(key, sessionPath)} disabled={stopping} aria-label={stopping ? "Stopping command" : "Stop command"} className="shrink-0">
              {stopping ? <Spinner size={20} label={null} /> : <SquareIcon aria-hidden className="size-4" />}
            </Button>
          ) : isOwned ? null : (
            <Button
              variant={command.trim() ? "primary" : "secondary"}
              size="icon"
              onClick={() => void handleRun(exclude)}
              disabled={!command.trim()}
              aria-label="Run command"
              className="shrink-0"
              data-testid="bash-run"
            >
              <ArrowUpIcon aria-hidden className="size-5" />
            </Button>
          )}
        </div>
        <label className="inline-flex min-h-11 items-center gap-2 text-meta text-muted-foreground">
          <input type="checkbox" className="size-4 accent-primary" checked={exclude} disabled={running || isOwned} onChange={e => setExclude(e.target.checked)} />
          Keep out of chat and recent commands
        </label>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 px-4 pb-6 pt-3">
          {host ? <ConnectionLine store={host.controller.getStore()} /> : null}
          {running ? (
            <p className="flex items-center gap-2 text-meta text-muted-foreground" aria-live="polite">
              <Spinner size={16} label={null} />
              Running…
            </p>
          ) : null}
          {running && live ? (
            <section className="overflow-hidden rounded-lg border border-hairline bg-surface-1">
              <div className="flex min-w-0 items-center justify-between gap-2 border-b border-hairline bg-surface-2 px-3 py-2 font-mono text-code">
                <span className="min-w-0 flex-1 truncate text-foreground">$ {runningCommand}</span>
                <span className="shrink-0 font-medium text-primary-text">running…</span>
              </div>
              <pre
                ref={liveView}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  liveFollow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                }}
                className="max-h-[50dvh] overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-code text-foreground"
                data-testid="bash-live"
              >
                {live}
              </pre>
            </section>
          ) : null}
          {error ? (
            error === STOPPED_WAITING ? (
              <p className="text-meta text-muted-foreground">{STOPPED_WAITING}</p>
            ) : (
              <Notice tone={isOwned ? "warning" : "danger"} action={errorRecoveryAction(error)}>{humanizeDaemonError(error)}</Notice>
            )
          ) : null}
          {output ? (
            <section className="flex min-w-0 flex-col gap-2" data-testid="bash-output">
              <div className="overflow-hidden rounded-lg border border-hairline bg-surface-1">
                <div className="flex min-w-0 items-center justify-between gap-2 border-b border-hairline bg-surface-2 px-3 py-2 font-mono text-code">
                  <span className="min-w-0 flex-1 truncate text-foreground">$ {output.command}</span>
                  {failed ? (
                    <Chip tone="danger">{output.cancelled ? "Cancelled" : `Exit ${output.exitCode}`}</Chip>
                  ) : (
                    <span className="inline-flex shrink-0 items-center gap-1 font-medium text-success">
                      <CheckCircle2Icon aria-hidden className="size-3.5" />
                      exit 0
                    </span>
                  )}
                </div>
                <pre className="max-h-[50dvh] overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-code text-foreground">
                  {output.output || "No output"}
                </pre>
              </div>
              {output.truncated ? <p className="px-1 text-meta text-muted-foreground">Output was cut short.</p> : null}
              {output.excluded ? (
                <p className="px-1 text-meta text-muted-foreground" data-testid="bash-excluded">Not added to the conversation.</p>
              ) : null}
            </section>
          ) : null}
          {recent.length > 0 ? (
            <RowGroup inset title="Recent">
              {recent.map((h) => (
                <Row
                  key={h}
                  leadingSize="sm-tile"
                  leading={<RowTile tone="page"><HistoryIcon aria-hidden /></RowTile>}
                  title={<span className="block truncate font-mono text-code text-foreground">{h}</span>}
                  onClick={() => updateCommand(h)}
                />
              ))}
            </RowGroup>
          ) : null}
          {!output && !running && !error && recent.length === 0 ? (
            <EmptyState
              icon={<SquareTerminalIcon />}
              title="Session shell"
              description="Runs in this project folder without interrupting the agent."
            />
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
