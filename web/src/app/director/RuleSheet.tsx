import { ArrowUpRightIcon, CheckIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useState, type JSX } from "react";

import { haptic } from "@/platform/haptic";
import { showToast } from "../Notices";
import { relativeTime } from "../session-format";
import { Row, RowGroup } from "../ui/Row";
import { IconAction } from "../ui/IconAction";
import { Segmented } from "../ui/Segmented";
import { BottomSheet, SectionLabel } from "../ui/Sheet";
import { useDirector } from "./DirectorScope";
import { isDirectorSessionPath } from "./director-state";
import { KIND_LABEL, scopeLabel, useMemoryChange, type RuleScope, type DirectorMemory, type DirectorRule, type RuleKind } from "./knowledge";

const SCOPES = [
  { value: "director", label: "Director" },
  { value: "all", label: "All agents" },
  { value: "files", label: "Files" },
  { value: "text", label: "Phrase" },
] as const;
const HINT: Record<RuleScope, string> = {
  director: "Director only, from the next turn.",
  all: "Director and new chats on this profile, including terminal chats.",
  files: "Reminds agents after matching edits. Doesn’t block writes.",
  text: "Matches agent replies, not your prompts.",
};
const KINDS = (["prompting", "you", "fact"] as const).map((value) => ({ value, label: KIND_LABEL[value] }));

/** Written on the sheet itself, not in a box on it. At 16px or more, or iOS zooms in on focus. */
const FIELD = "field-sizing-content block w-full resize-none bg-transparent caret-primary outline-none placeholder:text-tertiary";

/** One rule, to read, change, take back or drop; without `rule`, a new one. */
export function RuleSheet({ rule, memory, conflict, onClose }: {
  rule?: DirectorRule;
  conflict?: string;
  memory?: DirectorMemory;
  onClose: () => void;
}): JSX.Element {
  const director = useDirector();
  const { busy, change } = useMemoryChange();
  const [showVersions, setShowVersions] = useState(false);
  const [text, setText] = useState(rule?.text ?? "");
  const [when, setWhen] = useState(rule?.when ?? "");
  const [kind, setKind] = useState<RuleKind>(rule?.kind ?? "you");
  const [scope, setScope] = useState<RuleScope>(rule ? rule.scope ?? "director" : "all");
  const [trigger, setTrigger] = useState(rule?.trigger ?? "");
  const conditional = scope === "files" || scope === "text";

  const changed = !rule || text.trim() !== rule.text || when.trim() !== (rule.when ?? "") || kind !== rule.kind
    || scope !== (rule.scope ?? "director") || (conditional && trigger.trim() !== (rule.trigger ?? ""));
  const inForce = rule?.state === "active";
  const versions = rule ? (memory?.changes ?? []).filter((version) => version.id === rule.id).reverse() : [];
  const from = rule?.source?.session;

  const save = async () => {
    haptic("light");
    const wording = { text: text.trim(), when: when.trim(), kind, scope, trigger: conditional ? trigger.trim() : "" };
    if (await change(rule ? { action: "keep", id: rule.id, seen: rule.seq, ...wording } : { action: "save", ...wording })) onClose();
  };
  const remove = async () => {
    if (!rule) return;
    haptic("warning");
    const gone = await change({ action: rule.state === "suggested" ? "dismiss" : "remove", id: rule.id, seen: rule.seq });
    if (!gone) return;
    onClose();
    // One tap takes it away, so one tap brings it back.
    showToast("Forgotten", "info", { label: "Undo", onClick: () => void change({ action: "restore", id: gone.id, seen: gone.seq, to: rule.seq }) }, { kind: "undo" });
  };
  const back = async (to: number) => {
    if (!rule) return;
    haptic("light");
    if (await change({ action: "restore", id: rule.id, seen: rule.seq, to })) onClose();
  };

  return (
    <BottomSheet
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={rule ? "Rule" : "New rule"}
      testId="rule-sheet"
      headerActions={
        <span className="mr-1.5 flex items-center gap-3">
          {rule && (inForce || rule.state === "suggested") ? (
            <IconAction Icon={Trash2Icon} label={inForce ? "Forget this rule" : "Don’t remember"} data-testid="rule-remove" disabled={busy} onClick={() => void remove()} />
          ) : null}
          {inForce && !changed && !rule?.needsCheck && !conflict ? null : (
            <IconAction Icon={CheckIcon} label={rule?.needsCheck ? "Confirm for 90 days" : conflict && !changed ? "Keep as is" : inForce ? "Save" : "Remember"} tone="accent" className="bg-primary-tint" data-testid="rule-save" disabled={busy || !text.trim() || (conditional && !trigger.trim())} onClick={() => void save()} />
          )}
        </span>
      }
    >
      <div className="director-sheet flex flex-col gap-5 pb-4 [overflow-wrap:anywhere]">
        {conflict ? (
          <p className="break-words text-ui text-muted-foreground">Possible conflict: “{conflict}”<span className="mt-1 block text-meta">Confirm to keep this rule.</span></p>
        ) : null}
        <div className="flex flex-col divide-y divide-hairline rounded-xl bg-card px-4 py-3.5">
          <textarea
            data-testid="rule-text"
            aria-label="What to remember"
            placeholder="Always…"
            rows={rule ? 1 : 2}
            className={`${FIELD} pb-3.5 text-title text-foreground`}
            value={text}
            maxLength={600}
            onChange={(event) => setText(event.target.value)}
          />
          <label className="flex flex-col gap-0.5 pt-3.5">
            <span className="mb-1 text-note font-medium text-tertiary">When</span>
            <textarea data-testid="rule-when" rows={1} className={`${FIELD} text-row text-muted-foreground`} value={when} maxLength={500} aria-label="When it applies, and when not" placeholder="Any time" onChange={(event) => setWhen(event.target.value)} />
          </label>
        </div>
        <section className="flex flex-col gap-2.5">
          <SectionLabel className="px-4 pb-0">Scope</SectionLabel>
          <Segmented testId="rule-scope" className="[&_button]:px-0.5 [&_button]:text-note" aria-label="Where to use it" options={SCOPES} value={scope} onChange={(value) => { setScope(value); setTrigger(value === rule?.scope ? rule.trigger ?? "" : ""); }} />
          {conditional ? (
            <input data-testid="rule-trigger" aria-label={scope === "files" ? "File pattern" : "Phrase in a reply"} className={`${FIELD} border-b border-hairline py-2 text-body`} placeholder={scope === "files" ? "e.g. *.rs" : "e.g. ready to deploy"} maxLength={100} value={trigger} onChange={(event) => setTrigger(event.target.value)} />
          ) : null}
          <p className="px-4 text-note text-tertiary">{HINT[scope]}</p>
        </section>
        <section className="flex flex-col gap-2.5">
          <SectionLabel className="px-4 pb-0">Category</SectionLabel>
          <Segmented className="[&_button]:px-0.5 [&_button]:text-note" aria-label="What the rule is about" options={KINDS} value={kind} onChange={setKind} />
          {kind === "fact" ? <p className="px-4 text-note text-tertiary">{rule?.needsCheck ? "Paused. Confirm to renew for 90 days." : "Confirm facts every 90 days."}</p> : null}
        </section>
        {rule?.quote || rule?.why ? (
          <section>
            <div className="flex items-center justify-between pb-2">
              <SectionLabel className="px-4 pb-0">Source</SectionLabel>
              {from && !isDirectorSessionPath(from) && director ? (
                <IconAction Icon={ArrowUpRightIcon} className="-mr-1.5" label="Open the chat it came from" onClick={() => { onClose(); director.openChat(from); }} />
              ) : null}
            </div>
            <div className="rounded-xl bg-card flex flex-col gap-3 px-4 py-3">
              {rule.quote ? <p className="border-l-2 border-primary-text/60 pl-3 text-ui text-foreground">“{rule.quote}”</p> : null}
              {rule.why ? <p className="break-words text-ui text-tertiary">{rule.why}</p> : null}
            </div>
          </section>
        ) : null}
        {versions.length > 1 ? (
          <RowGroup testId="rule-versions">
            <Row title="Earlier versions" trailing={versions.length - 1} expanded={showVersions} onClick={() => setShowVersions(!showVersions)} />
            {showVersions ? versions.slice(1).map(version => (
              <div key={version.seq} className="flex items-start gap-3 px-4 py-3">
                <p className="min-w-0 flex-1 break-words text-ui">{version.text}
                  <span className="mt-1 block text-meta text-tertiary">{scopeLabel(version)} · {version.state} · {relativeTime(version.changed)}</span>
                </p>
                <IconAction Icon={Undo2Icon} label="Restore this version" className="-mr-1.5" disabled={busy} onClick={() => void back(version.seq)} />
              </div>
            )) : null}
          </RowGroup>
        ) : null}
      </div>
    </BottomSheet>
  );
}
