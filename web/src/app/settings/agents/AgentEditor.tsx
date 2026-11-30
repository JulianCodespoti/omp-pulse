import { SparklesIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import type { ModelInfo } from "../../../runtime/api-types";
import { writeOmpAgent, writeOmpRole, type OmpAgent, type OmpRole, type OmpScope, type OmpSource } from "../../../runtime/omp-admin";
import type { DaemonApi } from "../../../runtime/rpc-client";
import { ModelPicker, modelKey, useModelCatalogue } from "../../sessions/ModelPicker";
import { thinkingButtonLabel, thinkingChoices } from "../../sessions/thinking-levels";
import { Notice } from "../../ui/Notice";
import { humanizeDaemonError } from "../../ui/OwnedBySession";
import { Row, RowGroup } from "../../ui/Row";
import { BottomSheet, SheetFooter } from "../../ui/Sheet";

export type AgentSettingTarget = { kind: "agent"; agent: OmpAgent } | { kind: "role"; role: OmpRole };

const SCOPE_LABEL = { default: "Default", global: "All projects", project: "This project" };
// The session catalogue is for chat models. These omp roles can also name
// specialised models, or require a kind not represented in that catalogue.
const ROLE_EDITOR: Record<string, "selector" | "both" | undefined> = {
  image: "selector", web: "selector", speech: "selector", dictation: "selector",
  tiny: "both", memory: "both", judge: "both",
};
export function scopeLabel(scope: OmpSource): string { return SCOPE_LABEL[scope]; }

function ThinkingField({ model, value, disabled, onChange }: {
  model: ModelInfo;
  value: string | null;
  disabled: boolean;
  onChange: (value: string | null) => void;
}) {
  const choices = thinkingChoices(model);
  if (!choices.length) return <p className="px-4 text-meta text-muted-foreground">No thinking levels for this model.</p>;
  return (
    <label className="flex min-h-12 min-w-0 items-center justify-between gap-3 px-4 text-ui">
      Thinking
      <select
        data-testid="agent-thinking"
        value={value ?? ""}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value || null)}
        className="min-h-11 min-w-0 rounded-lg bg-surface-2 px-3 text-foreground"
      >
        <option value="">Use inherited setting</option>
        {value && !choices.includes(value) ? <option value={value} disabled>{thinkingButtonLabel(value)} (configured)</option> : null}
        {choices.map((level) => <option key={level} value={level}>{thinkingButtonLabel(level)}</option>)}
      </select>
    </label>
  );
}

/** Edits a scoped draft; the saved rows only change after omp acknowledges and is re-read. */
export function AgentEditor({ api, target, editing, onBusyChange, onClose, onSaved }: {
  api: DaemonApi;
  target: { scope: OmpScope; cwd: string | undefined };
  editing: AgentSettingTarget;
  onBusyChange: (busy: boolean) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { scope, cwd } = target;
  const agent = editing.kind === "agent" ? editing.agent : undefined;
  const role = editing.kind === "role" ? editing.role : undefined;
  const ownOverride = agent?.override?.source === scope ? agent.override : undefined;
  const ownModel = (role?.source === scope ? role.model : ownOverride?.model) ?? null;
  const ownThinking = ownOverride?.thinking ?? null;
  const [model, setModel] = useState(ownModel);
  const [thinking, setThinking] = useState(ownThinking);
  const [disabled, setDisabled] = useState(agent?.disabled ?? false);
  const [choosing, setChoosing] = useState(false);
  const [requestedCatalogue, requestCatalogue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  // The draft picker and thinking control share a catalogue that is not bound to a live session.
  const catalogue = useModelCatalogue(null, requestedCatalogue || Boolean(agent && ownModel), { cwd });
  const selected = catalogue.models.find((item) => modelKey(item) === model);
  const overrideChanged = model !== ownModel || thinking !== ownThinking;
  const enabledChanged = agent !== undefined && disabled !== agent.disabled;
  const roleEditor = role ? ROLE_EDITOR[role.role] : undefined;
  const hasPicker = roleEditor !== "selector";
  const validModel = !roleEditor || !overrideChanged || model === null || /^[^/\s]+\/\S+$/.test(model);
  const canSave = validModel && (overrideChanged || enabledChanged);
  const inheritedDisable = scope === "project" && agent?.disabledSource === "global";
  const allowClear = ownOverride || ownModel !== null || model !== null || thinking !== null;
  const originalModel = agent?.override?.model ?? agent?.definitionModel ?? role?.model;
  const displayedModel = model ?? (ownModel !== null ? "Use inherited setting" : originalModel ?? (agent ? "Parent’s model" : "Automatic"));
  const writeTarget = { scope, ...(cwd ? { cwd } : {}) };

  async function save(): Promise<void> {
    if (pending.current || !canSave) return;
    pending.current = true;
    setBusy(true);
    onBusyChange(true);
    setError(null);
    try {
      if (editing.kind === "agent") {
        await writeOmpAgent(api, {
          name: editing.agent.name,
          ...writeTarget,
          ...(overrideChanged ? { model, thinking } : {}),
          ...(enabledChanged ? { disabled } : {}),
        });
      } else {
        await writeOmpRole(api, { role: editing.role.role, model, ...writeTarget });
      }
      onSaved();
    } catch (cause: unknown) {
      setError(humanizeDaemonError(cause));
    } finally {
      pending.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  }

  return (
    <>
      <BottomSheet
        open
        onOpenChange={(open) => { if (!open && !pending.current) onClose(); }}
        testId="agent-settings-editor"
        title={agent ? agent.name : role ? `${role.label} · @${role.role}` : "Model role"}
        description={scopeLabel(scope)}
        footer={(
          <SheetFooter>
            <Button variant="primary" data-testid="agent-settings-save" disabled={busy || !canSave} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </SheetFooter>
        )}
      >
        <div className="flex flex-col gap-3" aria-busy={busy}>
          {error ? <Notice tone="danger" testId="agent-settings-error">{error}</Notice> : null}
          {agent?.description ? <p className="text-meta text-muted-foreground">{agent.description}</p> : null}
          <RowGroup>
            {roleEditor ? (
              <label className="flex flex-col gap-1.5 px-4 py-2 text-ui">
                Model selector
                <Input
                  value={model ?? ""}
                  placeholder={originalModel ?? "provider/model"}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={busy}
                  aria-invalid={!validModel}
                  data-testid="role-model-selector"
                  onChange={(event) => setModel(event.target.value.trim() || null)}
                />
                <span className="text-meta text-muted-foreground">Enter the full provider and model ID for this role.</span>
              </label>
            ) : null}
            {hasPicker ? (
              <Row
                leading={<SparklesIcon aria-hidden />}
                testId={agent ? "agent-choose-model" : "role-choose-model"}
                title={agent ? "Model override" : "Model"}
                subtitle={displayedModel}
                chevron
                disabled={busy}
                onClick={() => { requestCatalogue(true); setChoosing(true); }}
              />
            ) : null}
            {agent && selected ? <ThinkingField model={selected} value={thinking} disabled={busy} onChange={setThinking} /> : null}
            {agent ? (
              <Row
                title="Enabled"
                subtitle={inheritedDisable ? "Turned off for all projects; you can enable it here." : undefined}
                trailing={<Switch aria-label={`Enable ${agent.name}`} checked={!disabled} disabled={busy} data-testid="agent-enabled" onCheckedChange={(enabled) => setDisabled(!enabled)} />}
              />
            ) : null}
            {allowClear ? (
              <Row
                title={agent ? "Clear model and thinking override" : "Clear model assignment"}
                testId={agent ? "agent-clear-override" : "role-clear-model"}
                disabled={busy || model === null && thinking === null}
                onClick={() => { setModel(null); setThinking(null); }}
              />
            ) : null}
          </RowGroup>
        </div>
      </BottomSheet>
      {requestedCatalogue ? (
        <ModelPicker
          open={choosing}
          onOpenChange={setChoosing}
          draft={{
            catalogue,
            value: null,
            onChange: (choice) => {
              setModel(modelKey(choice.model));
              setThinking((level) => level && thinkingChoices(choice.model).includes(level) ? level : null);
            },
          }}
        />
      ) : null}
    </>
  );
}
