import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { ArrowUpIcon, CheckIcon, HistoryIcon, RotateCwIcon, SquareIcon, SquareTerminalIcon } from "lucide-react";

import { CopyButton } from "@/app/parts/CopyButton";
import { Chip } from "@/app/ui/Chip";
import { EmptyState } from "@/app/ui/EmptyState";
import { Notice } from "@/app/ui/Notice";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { Row, RowGroup } from "@/app/ui/Row";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { getDraftNamespace } from "@/app/composer/use-draft";
import { readTerminalHistory, rememberCommand } from "@/runtime/terminal-history";
import { commandPending, startCommand, stopCommand, STOPPED_WAITING, watchCommand } from "@/runtime/terminal-run";
import { useStoreValue } from "@/app/store-hooks";
import { StatusDot, StatusRing, type StatusTone } from "@/app/ui/Status";
import type { ConnectionState, OmpStoreApi } from "@/runtime/omp-store";
import { isOwnershipError } from "@/runtime/rpc-client";
import { consumeTerminalRequest, rejectTerminalRequest, useTerminalRequest, useWorkspaceHost } from "./workspace-host";
import { CARD_FORM, CARD_INPUT } from "./card-field";

export { appendLiveOutput } from "@/runtime/terminal-run";

const CONNECTION_LINE: Record<ConnectionState, { tone: StatusTone; text: string }> = {
  open: { tone: "success", text: "Connected to your computer" },
  connecting: { tone: "warning", text: "Connecting…" },
  reconnecting: { tone: "warning", text: "Reconnecting…" },
  offline: { tone: "danger", text: "Offline" },
  error: { tone: "danger", text: "Connection problem" },
  closed: { tone: "danger", text: "Not connected" },
};

/** One quiet line saying when a command cannot reach the computer. Hidden while connected. */
function ConnectionLine({ store }: { store: OmpStoreApi }): JSX.Element | null {
  const state = useStoreValue(store, (s) => s.connection);
  if (state === "open") return null;
  const line = CONNECTION_LINE[state];
  return (
    <p data-testid="terminal-connection" data-state={state} role="status" className="flex items-center gap-2 text-note text-tertiary">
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
  const handleRun = useCallback((excluded = false, submitted = commandRef.current) => {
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
      rejectTerminalRequest("The chat changed before the command started.", runRequest.id);
      return;
    }
    const timer = window.setTimeout(() => {
      if (!runRequest.isCurrent() || !active) {
        rejectTerminalRequest("The chat changed before the command started.", runRequest.id);
        return;
      }
      if (commandPending(key) || isOwned) {
        rejectTerminalRequest(isOwned
          ? "This chat cannot run terminal commands here."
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
        <label className="inline-flex min-h-11 items-center gap-2 text-note text-tertiary">
          <input type="checkbox" className="size-4 accent-primary" checked={exclude} disabled={running || isOwned} onChange={e => setExclude(e.target.checked)} />
          Keep out of the chat
        </label>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 px-4 pb-6 pt-3">
          {host ? <ConnectionLine store={host.controller.getStore()} /> : null}
          {running ? (
            <section className="overflow-hidden rounded-xl bg-card">
              <p className="flex min-w-0 items-center gap-3 px-4 py-3 font-mono text-code" aria-live="polite">
                <span className="min-w-0 flex-1 truncate text-foreground">$ {runningCommand}</span>
                <Chip tone="running" leading={<StatusRing />} className="font-sans">Running</Chip>
              </p>
              {live ? (
                <pre
                  ref={liveView}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    liveFollow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                  }}
                  className="max-h-[50dvh] overflow-auto whitespace-pre-wrap break-words px-4 pb-3 font-mono text-code text-muted-foreground"
                  data-testid="bash-live"
                >
                  {live}
                </pre>
              ) : null}
            </section>
          ) : null}
          {error ? (
            error === STOPPED_WAITING ? (
              <p className="text-note text-tertiary">{STOPPED_WAITING}</p>
            ) : (
              <Notice tone={isOwned ? "warning" : "danger"} action={errorRecoveryAction(error)}>{humanizeDaemonError(error)}</Notice>
            )
          ) : null}
          {output ? (
            <section className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-xl bg-card px-4 py-3" data-testid="bash-output">
              <p className="flex min-w-0 items-center gap-3 font-mono text-code">
                <span className="min-w-0 flex-1 truncate text-foreground">$ {output.command}</span>
                {failed
                  ? <Chip tone="danger" className="font-sans">{output.cancelled ? "Cancelled" : `Exit ${output.exitCode}`}</Chip>
                  : <Chip tone="success" leading={<CheckIcon aria-hidden />} className="font-sans">Done</Chip>}
              </p>
              <pre className="max-h-[50dvh] overflow-auto whitespace-pre-wrap break-words font-mono text-code text-muted-foreground">
                {output.output || "No output"}
              </pre>
              {output.truncated ? <p className="text-note text-tertiary">Cut short</p> : null}
              {output.excluded ? <p className="text-note text-tertiary" data-testid="bash-excluded">Not in the chat</p> : null}
              <div className="flex items-center gap-3">
                {/* The command itself, not the field: what is being written there stays. */}
                <Button size="sm" disabled={isOwned} onClick={() => handleRun(output.excluded, output.command)}>
                  <RotateCwIcon aria-hidden />
                  Run again
                </Button>
                {output.output ? <CopyButton text={output.output} label="Copy output" size="icon-sm" className="text-tertiary" /> : null}
              </div>
            </section>
          ) : null}
          {recent.length > 0 ? (
            <RowGroup title="Recent">
              {recent.map((h) => (
                <Row
                  key={h}
                  leading={<HistoryIcon aria-hidden />}
                  title={<span className="block truncate font-mono text-code text-foreground">{h}</span>}
                  onClick={() => updateCommand(h)}
                />
              ))}
            </RowGroup>
          ) : null}
          {!output && !running && !error && recent.length === 0 ? (
            <EmptyState
              icon={<SquareTerminalIcon />}
              title="No commands yet"
            />
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
