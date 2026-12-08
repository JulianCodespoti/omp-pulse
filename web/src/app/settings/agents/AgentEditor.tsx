import { RotateCcwIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ModelInfo } from "../../../runtime/api-types";
import { writeOmpAgent, writeOmpRole, type OmpAgent, type OmpRole, type OmpScope, type OmpSource } from "../../../runtime/omp-admin";
import type { DaemonApi } from "../../../runtime/rpc-client";
import { EffortGaugeSlider } from "../../composer/EffortGaugeSlider";
import { shortModel } from "../../session-format";
import { ModelPicker, modelKey, useModelCatalogue } from "../../sessions/ModelPicker";
import { thinkingChoices } from "../../sessions/thinking-levels";
import { Notice } from "../../ui/Notice";
import { humanizeDaemonError } from "../../ui/OwnedBySession";
import { ProviderLogo } from "../../ui/ProviderLogo";
import { Row, RowGroup, SwitchRow } from "../../ui/Row";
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

function splitSelector(selector: string | null | undefined): { provider: string; modelId: string } | null {
  if (!selector || selector.startsWith("@")) return null;
  const slash = selector.indexOf("/");
  if (slash <= 0) return null;
  return { provider: selector.slice(0, slash), modelId: selector.slice(slash + 1) };
}

function ThinkingSliderField({ model, value, disabled, onChange }: {
  model: ModelInfo;
  value: string | null;
  disabled: boolean;
  onChange: (value: string | null) => void;
}) {
  const choices = thinkingChoices(model);
  if (!choices.length) return null;
  return (
    <div className="px-4 py-3.5">
      <EffortGaugeSlider
        testId="agent-thinking"
        optionTestId="agent-thinking-option"
        choices={choices}
        value={value ?? ""}
        disabled={disabled}
        onSelect={(level) => onChange(level)}
        headerTrailing={
          value ? (
            <button
              type="button"
              disabled={disabled}
              data-testid="agent-thinking-inherit"
              aria-label="Reset thinking level"
              title="Reset thinking level"
              onClick={() => onChange(null)}
              className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground disabled:opacity-45"
            >
              <RotateCcwIcon aria-hidden className="size-3.5" strokeWidth={1.7} />
            </button>
          ) : null
        }
      />
    </div>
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
  const allowClear = ownOverride || ownModel !== null || model !== null || thinking !== null;
  const originalModel = agent?.override?.model ?? agent?.definitionModel ?? role?.model;
  const effectiveSelector = model ?? (ownModel !== null ? null : originalModel);
  const logoParts = splitSelector(effectiveSelector);
  const displayedModel = effectiveSelector
    ? logoParts ? shortModel(logoParts.modelId) : effectiveSelector
    : ownModel !== null ? "Inherited" : (agent ? "Parent’s model" : "Automatic");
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
        title={agent ? agent.name : role ? role.label : "Model role"}
        description={role ? `@${role.role}` : undefined}
        headerActions={
          allowClear ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid={agent ? "agent-clear-override" : "role-clear-model"}
              aria-label="Reset to default"
              title="Reset to default"
              disabled={busy || (model === null && thinking === null)}
              onClick={() => { setModel(null); setThinking(null); }}
              className="size-[44px] text-muted-foreground hover:text-foreground"
            >
              <RotateCcwIcon aria-hidden className="size-4.5" strokeWidth={1.6} />
            </Button>
          ) : undefined
        }
        footer={(
          <SheetFooter>
            <Button variant="primary" data-testid="agent-settings-save" disabled={busy || !canSave} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </SheetFooter>
        )}
      >
        <div className="flex flex-col gap-3.5" aria-busy={busy}>
          {error ? <Notice tone="danger" testId="agent-settings-error">{error}</Notice> : null}

          <RowGroup inset="sheet">
            {hasPicker ? (
              <Row
                testId={agent ? "agent-choose-model" : "role-choose-model"}
                title="Model"
                trailing={
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    {logoParts ? (
                      <ProviderLogo model={logoParts.modelId} provider={logoParts.provider} className="size-4 shrink-0" />
                    ) : null}
                    <span className="truncate">{displayedModel}</span>
                  </span>
                }
                chevron
                disabled={busy}
                onClick={() => { requestCatalogue(true); setChoosing(true); }}
              />
            ) : null}
            {roleEditor ? (
              <label className="flex flex-col gap-1.5 px-4 py-3 text-ui">
                Model
                <Input
                  value={model ?? ""}
                  placeholder={originalModel ?? "provider/model"}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={busy}
                  aria-invalid={!validModel}
                  data-testid="role-model-selector"
                  className="h-10 rounded-full border-border-subtle bg-surface-3/60 px-3.5 font-mono text-code"
                  onChange={(event) => setModel(event.target.value.trim() || null)}
                />
              </label>
            ) : null}
            {agent && selected ? <ThinkingSliderField model={selected} value={thinking} disabled={busy} onChange={setThinking} /> : null}
          </RowGroup>

          {agent ? (
            <RowGroup inset="sheet">
              <SwitchRow
                title="Enabled"
                checked={!disabled}
                disabled={busy}
                ariaLabel={`Enable ${agent.name}`}
                switchTestId="agent-enabled"
                onCheckedChange={(enabled) => setDisabled(!enabled)}
              />
            </RowGroup>
          ) : null}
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
              setThinking((level) => (level && thinkingChoices(choice.model).includes(level) ? level : null));
            },
          }}
        />
      ) : null}
    </>
  );
}
