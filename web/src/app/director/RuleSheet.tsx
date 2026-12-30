import { ArrowUpRightIcon, CheckIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useState, type JSX } from "react";

import { haptic } from "@/platform/haptic";
import { showToast } from "../Notices";
import { relativeTime } from "../session-format";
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
  director: "Only Director sees this, from its next turn.",
  all: "Director and new omp sessions using this profile, including terminal chats.",
  files: "An omp reminder when an edit or write matches this pattern. Not a guard before the edit.",
  text: "An omp reminder when an agent writes this phrase in a reply. It doesn’t match your prompts.",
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
          <p className="break-words text-ui text-muted-foreground">Possible conflict: “{conflict}”<span className="mt-1 block text-meta">Edit the rule, forget it or tap the tick to keep it as is.</span></p>
        ) : null}
        <div className="flex flex-col divide-y divide-hairline director-panel px-4 py-3.5">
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
            <span className="mb-1 text-note font-medium text-primary-text">When</span>
            <textarea data-testid="rule-when" rows={1} className={`${FIELD} text-row text-muted-foreground`} value={when} maxLength={500} aria-label="When it applies, and when not" placeholder="Any time" onChange={(event) => setWhen(event.target.value)} />
          </label>
        </div>
        <section className="flex flex-col gap-2.5">
          <SectionLabel className="px-1 pb-0 font-semibold">Where to use it</SectionLabel>
          <Segmented testId="rule-scope" variant="card" className="[&_button]:px-0.5 [&_button]:text-note" aria-label="Where to use it" options={SCOPES} value={scope} onChange={(value) => { setScope(value); setTrigger(value === rule?.scope ? rule.trigger ?? "" : ""); }} />
          {conditional ? (
            <input data-testid="rule-trigger" aria-label={scope === "files" ? "File pattern" : "Phrase in a reply"} className={`${FIELD} border-b border-hairline py-2 text-body`} placeholder={scope === "files" ? "e.g. *.rs" : "e.g. ready to deploy"} maxLength={100} value={trigger} onChange={(event) => setTrigger(event.target.value)} />
          ) : null}
          <p className="text-meta text-muted-foreground">{HINT[scope]}</p>
        </section>
        <section className="flex flex-col gap-2.5">
          <SectionLabel className="px-1 pb-0 font-semibold">Category</SectionLabel>
          <Segmented variant="card" className="[&_button]:px-0.5 [&_button]:text-note" aria-label="What the rule is about" options={KINDS} value={kind} onChange={setKind} />
          {kind === "fact" ? <p className="text-meta text-muted-foreground">{rule?.needsCheck ? "Paused. Tap the tick to confirm this is still true for another 90 days." : "Facts pause after 90 days until you confirm them."}</p> : null}
        </section>
        {rule?.quote || rule?.why ? (
          <section>
            <div className="flex items-center justify-between pb-2">
              <SectionLabel className="px-1 pb-0 font-semibold">Why</SectionLabel>
              {from && !isDirectorSessionPath(from) && director ? (
                <IconAction Icon={ArrowUpRightIcon} className="-mr-1.5" label="Open the chat it came from" onClick={() => { onClose(); director.openChat(from); }} />
              ) : null}
            </div>
            <div className="director-panel flex flex-col gap-3 px-4 py-3">
              {rule.quote ? <p className="border-l-2 border-primary-text/60 pl-3 text-ui text-foreground">“{rule.quote}”</p> : null}
              {rule.why ? <p className="break-words text-ui text-tertiary">{rule.why}</p> : null}
            </div>
          </section>
        ) : null}
        {versions.length > 1 ? (
          <section data-testid="rule-versions">
            <SectionLabel className="px-1 font-semibold">History</SectionLabel>
            <div className="divide-y divide-hairline director-panel px-4">
              {versions.map((version, at) => (
                <div key={version.seq} className="flex items-start gap-3 py-3">
                  <p className="min-w-0 flex-1 break-words text-ui text-muted-foreground">{version.text}<span className="block text-meta text-tertiary">{scopeLabel(version)} · {version.state}</span></p>
                  <span className="pt-0.5 text-meta tabular-nums text-tertiary">{relativeTime(version.changed)}</span>
                  {at > 0 ? <IconAction Icon={Undo2Icon} label="Go back to this" className="-my-1.5 -mr-1.5" disabled={busy} onClick={() => void back(version.seq)} />
                    : <span aria-hidden className="-mr-1.5 w-8 shrink-0" />}
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </BottomSheet>
  );
}
