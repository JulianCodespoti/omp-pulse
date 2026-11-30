import { useCallback, useId, useState } from "react";
import { CircleGaugeIcon, UsersRoundIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { listOmpConfig, writeOmpConfig, type OmpJson, type OmpSetting } from "../../runtime/omp-admin";
import type { DaemonApi } from "../../runtime/rpc-client";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup } from "../ui/Row";
import { OmpReadOnly, OmpSettingsState, useOmpSettingsData, type OmpSettingsPageProps } from "./omp-settings-data";

const SOURCE = { default: "Default", global: "All projects", project: "This project" };

const GROUPS = [
  { title: "Models and thinking", matches: (key: string) => key === "defaultThinkingLevel" || key === "enabledModels" },
  { title: "Retries", matches: (key: string) => key.startsWith("retry.") },
  { title: "Editing", matches: (key: string) => key.startsWith("edit.") },
  { title: "Providers and cost", matches: (key: string) => key.startsWith("providers.") || key.startsWith("tier.") },
  { title: "Spending defaults", matches: (key: string) => key === "session.warnCost" || key === "session.maxCost" },
];

/** Edit supported omp defaults, showing effective project values without changing the project layer. */
export function OmpSettingsPage({ api, cwd, canManage, onCompaction, onAgents }: OmpSettingsPageProps & {
  onCompaction: () => void;
  onAgents: () => void;
}) {
  const read = useCallback((signal: AbortSignal) => listOmpConfig(api, cwd, signal), [api, cwd]);
  const { load, reload } = useOmpSettingsData(read);

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="omp-settings-page">
      <p className="text-meta text-muted-foreground">
        Changes are saved for all projects. Settings supplied by this project are shown as read-only.
      </p>
      {!canManage ? <OmpReadOnly subject="omp settings" /> : null}
      <RowGroup inset title="Related settings">
        <Row leading={<CircleGaugeIcon />} title="Compaction" subtitle="Automatic compaction defaults" chevron onClick={onCompaction} testId="omp-settings-compaction" />
        <Row leading={<UsersRoundIcon />} title="Agents and roles" chevron onClick={onAgents} testId="omp-settings-agents" />
      </RowGroup>
      <OmpSettingsState load={load} reload={reload} loadingLabel="Loading omp settings">
        {({ settings }) => GROUPS.map(({ title, matches }) => {
          const rows = settings.filter(({ key }) => matches(key));
          return rows.length > 0 ? (
            <RowGroup inset key={title} title={title}>
              {rows.map((setting) => (
                <SettingEditor key={setting.key} initial={setting} api={api} canManage={canManage} />
              ))}
            </RowGroup>
          ) : null;
        })}
      </OmpSettingsState>
    </div>
  );
}

function draftText(setting: OmpSetting): string {
  const { value, schema } = setting;
  if (value === null) return "";
  if (schema.type === "record") return JSON.stringify(value, null, 2);
  if (Array.isArray(value)) return value.join("\n");
  return String(value);
}

type ParsedDraft = { value: OmpJson } | { error: string };

function parseDraft(draft: string, schema: OmpSetting["schema"]): ParsedDraft {
  switch (schema.type) {
    case "enum":
      return schema.enum?.includes(draft) ? { value: draft } : { error: "Choose one of the available options." };
    case "string": return { value: draft };
    case "number": {
      const value = Number(draft);
      return draft.trim() && Number.isFinite(value) && (schema.min === undefined || value >= schema.min)
        && (schema.max === undefined || value <= schema.max)
        ? { value } : { error: "Enter a number within the allowed range." };
    }
    case "string[]": return { value: draft.split("\n").map((item) => item.trim()).filter(Boolean) };
    case "record": {
      try {
        const value: OmpJson = JSON.parse(draft);
        if (value !== null && typeof value === "object" && !Array.isArray(value)) return { value };
      } catch {
        // A partly edited record is not valid JSON yet.
      }
      return { error: "Enter a JSON object." };
    }
    case "boolean": return { value: draft === "true" };
  }
}

function SettingEditor({ initial, api, canManage }: { initial: OmpSetting; api: DaemonApi; canManage: boolean }) {
  const id = useId();
  const descriptionId = `${id}-description`;
  const [setting, setSetting] = useState(initial);
  const [draft, setDraft] = useState(() => draftText(initial));
  const [pending, setPending] = useState<"save" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { key, value, source, schema } = setting;
  const editable = canManage && source !== "project";
  const boolean = schema.type === "boolean";
  const numeric = schema.type === "number";
  const dirty = draft !== draftText(setting);

  async function change(change: { value: OmpJson } | { reset: true }) {
    if (!editable || pending) return;
    setPending("reset" in change ? "reset" : "save");
    setError(null);
    try {
      const saved = await writeOmpConfig(api, { key, scope: "global", ...change });
      setSetting(saved.setting);
      setDraft(draftText(saved.setting));
    } catch (cause) {
      setError(humanizeDaemonError(cause));
    } finally {
      setPending(null);
    }
  }

  const inputProps = {
    id,
    value: draft,
    disabled: pending !== null,
    "aria-describedby": descriptionId,
  };
  return (
    <form
      className="flex min-w-0 flex-col gap-2 px-4 py-3"
      data-testid={`omp-setting-${key}`}
      aria-busy={pending !== null}
      onSubmit={(event) => {
        event.preventDefault();
        if (!editable || boolean || !dirty) return;
        const result = parseDraft(draft, schema);
        if ("error" in result) setError(result.error);
        else void change(result);
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {editable && !boolean ? <label htmlFor={id} className="text-ui">{schema.label}</label> : <div className="text-ui">{schema.label}</div>}
          <div id={descriptionId} className="text-meta text-muted-foreground">
            <p>{schema.description}</p>
            <p>{SOURCE[source]}</p>
            {numeric && (schema.unit || schema.min !== undefined || schema.max !== undefined) ? (
              <p>{[schema.unit, schema.min === undefined ? null : `Min ${schema.min}`, schema.max === undefined ? null : `Max ${schema.max}`].filter(Boolean).join(" · ")}</p>
            ) : null}
          </div>
        </div>
        {editable && boolean ? (
          <Switch aria-label={schema.label} aria-describedby={descriptionId} checked={value === true} disabled={pending !== null} onCheckedChange={(value) => void change({ value })} />
        ) : null}
      </div>
      {!editable ? (
        <p className="whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
          {value === null ? "Not set" : typeof value === "boolean" ? (value ? "On" : "Off") : draftText(setting) || "None"}
        </p>
      ) : schema.type === "enum" ? (
        <select
          {...inputProps}
          onChange={(event) => setDraft(event.currentTarget.value)}
          className="h-10 w-full min-w-0 rounded-md border border-control bg-surface-1 px-2.5 text-body focus-visible:border-ring disabled:opacity-50"
        >
          {!schema.enum?.includes(draft) ? <option value={draft} disabled>{draft || "Not set"}</option> : null}
          {schema.enum?.map((option) => <option value={option} key={option}>{option}</option>)}
        </select>
      ) : schema.type === "string[]" || schema.type === "record" ? (
        <>
          <Textarea {...inputProps} rows={3} spellCheck={false} onChange={(event) => setDraft(event.currentTarget.value)} />
          <p className="text-meta text-muted-foreground">{schema.type === "string[]" ? "One entry per line." : "Enter a JSON object."}</p>
        </>
      ) : !boolean ? (
        <Input
          {...inputProps}
          type={numeric ? "number" : "text"}
          min={schema.min}
          max={schema.max}
          step={numeric ? "any" : undefined}
          placeholder={value === null ? "Not set" : undefined}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
      ) : null}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {editable && (!boolean || source === "global" || pending !== null) ? (
        <div className="flex flex-wrap items-center gap-2">
          {!boolean ? <Button type="submit" size="sm" disabled={!dirty || pending !== null}>{pending === "save" ? "Saving…" : "Save"}</Button> : null}
          {boolean && pending === "save" ? <span className="text-meta text-muted-foreground" role="status">Saving…</span> : null}
          {source === "global" ? (
            <Button type="button" size="sm" variant="ghost" disabled={pending !== null} data-testid="omp-setting-reset" onClick={() => void change({ reset: true })}>
              {pending === "reset" ? "Resetting…" : "Reset to default"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
