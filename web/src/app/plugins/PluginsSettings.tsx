import { ArrowUpRightIcon, ListFilterIcon, PowerIcon, PowerOffIcon, PuzzleIcon, TextCursorInputIcon, ToggleRightIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { JSX, ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { argvLine, type PluginInfo, type PluginOptionInfo } from "../../domain/plugins";
import { pluginHost } from "../../runtime/plugin-host";
import { showErrorToast } from "../Notices";
import { openPluginPage } from "../nav/panels";
import { Chip, type ChipTone } from "../ui/Chip";
import { EmptyState } from "../ui/EmptyState";
import { ErrorNotice } from "../ui/ErrorNotice";
import { Notice } from "../ui/Notice";
import { Row, RowGroup, RowSkeleton, SwitchRow } from "../ui/Row";
import { ChoiceRow } from "../ui/SelectRow";
import { usePluginHost } from "./use-plugin-host";

const SLOT_LABEL: Record<string, string> = {
  "composer.status": "Extensions in the plus menu",
  "composer.actions": "The plus menu",
  drawer: "Side drawer",
  page: "Its own page",
  workspace: "A tab in the chat's workspace",
  "session.row": "Chat list rows",
  "session.menu": "Chat menus",
  "transcript.tool": "Tool call cards",
  "transcript.message": "Extension message cards",
};

// Only what a tap lets a plugin do; `session.read` is a "Sees" line, not an action.
// The CLI prints the same words (src/bin/omp-pulse/plugin.rs `permission_text`).
const PERMISSION_LABEL: Record<string, string> = {
  "session.compose": "Put text in the message box",
  "session.prompt": "Send messages, skills and prompt templates to the chat",
  "session.bash": "Run any shell command on this computer, in the chat’s folder",
  "session.rpc": "Read the whole chat and change it (settings, rewind, fork, compact)",
};

/** The plugin's state as the chip beside its name says it; amber waits for the reader. */
function stateChip(plugin: PluginInfo, stopped: boolean): { label: string; tone: ChipTone } {
  if (stopped) return { label: "Stopped", tone: "warning" };
  switch (plugin.status) {
    case "enabled":
      return { label: "On", tone: "success" };
    case "disabled":
      return { label: "Off", tone: "neutral" };
    case "needs_review":
      return { label: plugin.changed ? "Changed" : "Review", tone: "warning" };
    case "invalid":
      return { label: "Can\u2019t load", tone: "danger" };
  }
}

function Fact({ label, children, testId }: { label: string; children: ReactNode; testId?: string }): JSX.Element {
  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-1">
      <h3 className="text-note font-medium text-muted-foreground">{label}</h3>
      <div className="flex min-w-0 flex-col gap-1 text-ui text-foreground">{children}</div>
    </div>
  );
}

const Command = ({ argv }: { argv: string[] }): JSX.Element => (
  <code className="break-words font-mono text-code [overflow-wrap:anywhere]">{argvLine(argv)}</code>
);

/** Shown wherever plugins are held back by the crash guard; one tap starts them again. */
export function PluginsHaltedNotice(): JSX.Element {
  return (
    <Notice tone="warning" action={{ label: "Start plugins", onClick: () => pluginHost.resume() }}>
      Plugins are stopped: the app didn’t finish starting last time.
    </Notice>
  );
}

/** Settings › Plugins: what is installed on the computer, what each one does, and the on/off switch. */
export function PluginsSettings(): JSX.Element {
  const { catalog, catalogError, runtimes, haltedAfterCrash } = usePluginHost();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const toggleExpanded = (id: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  useEffect(() => {
    void pluginHost.refresh();
  }, []);

  // Resolves to whether the call succeeded; a failure is already shown as a toast.
  const track = (id: string, work: Promise<void>): Promise<boolean> => {
    setPending((ids) => new Set(ids).add(id));
    return work
      .then(() => true, (error: unknown) => {
        showErrorToast(error);
        return false;
      })
      .finally(() => {
        setPending((ids) => {
          const next = new Set(ids);
          next.delete(id);
          return next;
        });
      });
  };
  const decide = (id: string, enabled: boolean, hash?: string): void => void track(id, pluginHost.setEnabled(id, enabled, hash));

  let body: JSX.Element;
  if (catalog === null) {
    body = catalogError ? (
      <ErrorNotice message={catalogError} onRetry={() => void pluginHost.refresh()} />
    ) : (
      <>
        <RowGroup><RowSkeleton leading /></RowGroup>
        <RowGroup><RowSkeleton leading /></RowGroup>
      </>
    );
  } else if (catalogError) {
    body = <ErrorNotice message={catalogError} onRetry={() => void pluginHost.refresh()} />;
  } else if (catalog.length === 0) {
    body = (
      <EmptyState
        testId="plugins-empty"
        icon={<PuzzleIcon />}
        title="No plugins"
        description="On the computer: omp-pulse plugin link <folder>"
      />
    );
  } else {
    body = (
      <>
        {haltedAfterCrash ? <PluginsHaltedNotice /> : null}
        {catalog.map((plugin) => {
          const busy = pending.has(plugin.id);
          const failure = runtimes[plugin.id]?.state === "failed" ? runtimes[plugin.id]?.error : undefined;
          const valid = plugin.status !== "invalid";
          const stopped = failure !== undefined && plugin.status === "enabled";
          const state = stateChip(plugin, stopped);
          // One that waits for a decision always shows what it may do and what it runs,
          // so nobody turns on a command they were not shown.
          const needsReview = plugin.status === "needs_review";
          const open = valid && (needsReview || expanded.has(plugin.id));
          const readsRows = plugin.slots.some((slot) => slot === "session.row" || slot === "session.menu");
          const can = plugin.permissions.filter((permission) => permission !== "session.read");
          return (
            <div key={plugin.id} data-testid="plugin-row" data-plugin={plugin.id} data-status={plugin.status} data-changed={needsReview && plugin.changed ? "true" : undefined} className="flex min-w-0 flex-col gap-3">
              <RowGroup>
                <Row
                  leading={<PuzzleIcon className={plugin.status === "disabled" ? "text-tertiary" : undefined} />}
                  title={
                    <span className="inline-flex max-w-full items-center gap-2">
                      <span className="truncate">{plugin.name}</span>
                      <Chip tone={state.tone}>{state.label}</Chip>
                    </span>
                  }
                  subtitle={valid ? undefined : (plugin.error ?? "Unknown error")}
                  {...(valid && !needsReview ? { expanded: open, onClick: () => toggleExpanded(plugin.id), testId: "plugin-details-toggle" } : {})}
                />
                {open ? (
                  <div className="flex min-w-0 flex-col gap-4 px-4 pb-4 pt-3">
                    {plugin.description ? <p className="break-words text-ui text-muted-foreground">{plugin.description}</p> : null}
                    <Fact label="Shows">
                      <span>{plugin.slots.map((slot) => SLOT_LABEL[slot] ?? slot).join(", ")}</span>
                    </Fact>
                    {plugin.sources.length > 0 ? (
                      <Fact label="Runs on the computer">
                        {plugin.sources.map((source) => (
                          <span key={source.id} className="min-w-0">
                            <Command argv={source.command} /> <span className="whitespace-nowrap text-meta text-tertiary">every {source.intervalS} s</span>
                          </span>
                        ))}
                      </Fact>
                    ) : null}
                    {readsRows || plugin.permissions.includes("session.read") || plugin.tools.length > 0 || plugin.messages.length > 0 ? (
                      <Fact label="Sees" testId="plugin-review-sees">
                        {readsRows ? <span>Every chat’s title, folder and model</span> : null}
                        {plugin.permissions.includes("session.read") ? <span>The open chat’s title, folder and model</span> : null}
                        {plugin.tools.length > 0 ? <span>What {plugin.tools.join(", ")} is asked and answers</span> : null}
                        {plugin.messages.length > 0 ? <span>Messages of type {plugin.messages.join(", ")}</span> : null}
                      </Fact>
                    ) : null}
                    {can.length > 0 ? (
                      <Fact label="Can, when you tap" testId="plugin-review-can">
                        {can.map((permission) => <span key={permission}>{PERMISSION_LABEL[permission] ?? permission}</span>)}
                      </Fact>
                    ) : null}
                    {plugin.actions.length > 0 ? (
                      <Fact label="Can run, when you tap" testId="plugin-review-actions">
                        {plugin.actions.map((action) => (
                          <span key={action.id} className="min-w-0">
                            {action.label}: <Command argv={action.command} />
                            {action.argPattern ? <span className="text-meta text-tertiary"> {"{arg}"} matches <code className="break-words font-mono [overflow-wrap:anywhere]">{action.argPattern}</code></span> : null}
                          </span>
                        ))}
                      </Fact>
                    ) : null}
                    {plugin.warnings.length > 0 ? (
                      <ul data-testid="plugin-review-warnings" className="flex flex-col gap-1 text-note text-warning">
                        {plugin.warnings.map((warning) => (
                          <li key={warning} className="break-words">{warning}</li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-3">
                      {plugin.status === "enabled" ? (
                        <>
                          {plugin.slots.includes("page") ? (
                            <Button size="sm" variant="primary" data-testid="plugin-open" disabled={busy} onClick={() => openPluginPage(plugin.id)}>
                              <ArrowUpRightIcon data-icon="inline-start" />
                              Open
                            </Button>
                          ) : null}
                          <Button size="sm" variant="secondary" data-testid="plugin-disable" disabled={busy} onClick={() => decide(plugin.id, false)}>
                            <PowerOffIcon data-icon="inline-start" />
                            Turn off
                          </Button>
                        </>
                      ) : (
                        <Button size="sm" variant="primary" data-testid="plugin-enable" disabled={busy} onClick={() => decide(plugin.id, true, plugin.hash)}>
                          <PowerIcon data-icon="inline-start" />
                          Turn on
                        </Button>
                      )}
                    </div>
                  </div>
                ) : null}
              </RowGroup>
              {failure ? (
                <Notice
                  tone="warning"
                  action={plugin.status === "enabled" ? { label: "Restart", onClick: () => pluginHost.restart(plugin.id) } : undefined}
                >
                  {failure}
                </Notice>
              ) : null}
              {open && plugin.options.length > 0 ? (
                <RowGroup aria-label={`${plugin.name} options`}>
                  {plugin.options.map((option) => (
                    <OptionControl
                      key={option.id}
                      option={option}
                      value={plugin.optionValues[option.id] ?? option.default}
                      disabled={busy}
                      onSave={(value) => track(plugin.id, pluginHost.setOptions(plugin.id, { [option.id]: value }))}
                    />
                  ))}
                </RowGroup>
              ) : null}
            </div>
          );
        })}
      </>
    );
  }

  return (
    <div data-testid="plugins-settings" className="flex min-w-0 flex-col gap-6">
      {body}
    </div>
  );
}

/** One plugin option, edited in place. Text saves on blur or Enter; the rest save on change. */
function OptionControl({ option, value, disabled, onSave }: {
  option: PluginOptionInfo;
  value: boolean | string;
  disabled: boolean;
  onSave: (value: boolean | string) => Promise<boolean>;
}): JSX.Element {
  if (option.type === "bool") {
    return (
      <SwitchRow
        testId="plugin-option"
        data-option={option.id}
        leading={<ToggleRightIcon />}
        title={option.label}
        checked={value === true}
        disabled={disabled}
        onCheckedChange={(checked) => void onSave(checked)}
      />
    );
  }
  if (option.type === "choice") {
    return (
      <ChoiceRow
        testId="plugin-option"
        data-option={option.id}
        leading={<ListFilterIcon />}
        title={option.label}
        value={String(value)}
        options={option.choices.map((choice) => ({ value: choice, label: choice }))}
        disabled={disabled}
        onChange={(next) => void onSave(next)}
      />
    );
  }
  return <TextOption option={option} value={String(value)} disabled={disabled} onSave={onSave} />;
}

function TextOption({ option, value, disabled, onSave }: {
  option: PluginOptionInfo;
  value: string;
  disabled: boolean;
  onSave: (value: string) => Promise<boolean>;
}): JSX.Element {
  const [draft, setDraft] = useState(value);
  // The text being posted right now, so Enter then blur does not post twice.
  const saving = useRef<string | null>(null);
  // The saved value is the truth: follow it after a save or a refresh.
  useEffect(() => setDraft(value), [value]);
  const commit = (): void => {
    if (draft === value || draft === saving.current) return;
    saving.current = draft;
    void onSave(draft).then((saved) => {
      saving.current = null;
      // A rejected save leaves the stored value; show it, not the unsaved text.
      if (!saved) setDraft(value);
    });
  };
  return (
    <Row
      testId="plugin-option"
      data-option={option.id}
      leading={<TextCursorInputIcon />}
      title={option.label}
      trailing={
        // As tall as the row, so a tap anywhere at its end lands in the field.
        <Input
          aria-label={option.label}
          className="-my-2.5 h-[52px] bg-transparent px-0 text-right text-tertiary focus-visible:border-transparent focus-visible:text-foreground"
          value={draft}
          maxLength={200}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
        />
      }
    />
  );
}
