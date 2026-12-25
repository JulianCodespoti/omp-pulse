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
import { KIND_LABEL, useMemoryChange, type DirectorMemory, type DirectorRule, type RuleKind } from "./knowledge";

const KINDS = (["prompting", "you", "fact"] as const).map((value) => ({ value, label: KIND_LABEL[value] }));

/** Written on the sheet itself, not in a box on it. At 16px or more, or iOS zooms in on focus. */
const FIELD = "field-sizing-content block w-full resize-none bg-transparent caret-primary outline-none placeholder:text-tertiary";

/** One rule, to read, change, take back or drop; without `rule`, a new one. */
export function RuleSheet({ rule, memory, onClose }: {
  rule?: DirectorRule;
  memory?: DirectorMemory;
  onClose: () => void;
}): JSX.Element {
  const director = useDirector();
  const { busy, change } = useMemoryChange();
  const [text, setText] = useState(rule?.text ?? "");
  const [when, setWhen] = useState(rule?.when ?? "");
  const [kind, setKind] = useState<RuleKind>(rule?.kind ?? "prompting");

  const changed = !rule || text.trim() !== rule.text || when.trim() !== (rule.when ?? "") || kind !== rule.kind;
  const inForce = rule?.state === "active";
  const versions = rule ? (memory?.changes ?? []).filter((version) => version.id === rule.id).reverse() : [];
  const from = rule?.source?.session;

  const save = async () => {
    haptic("light");
    const wording = { text: text.trim(), when: when.trim(), kind };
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
          {inForce && !changed ? null : (
            <IconAction Icon={CheckIcon} label={inForce ? "Save" : "Remember"} tone="accent" data-testid="rule-save" disabled={busy || !text.trim()} onClick={() => void save()} />
          )}
        </span>
      }
    >
      <div className="flex flex-col gap-5 pb-6">
        <div className="flex flex-col divide-y divide-hairline rounded-xl bg-card px-4 py-3.5">
          <textarea
            data-testid="rule-text"
            aria-label="What Director should do or know"
            placeholder="Always…"
            rows={rule ? 1 : 2}
            className={`${FIELD} pb-3.5 text-title text-foreground`}
            value={text}
            maxLength={600}
            onChange={(event) => setText(event.target.value)}
          />
          <label className="flex flex-col gap-0.5 pt-3.5">
            <span className="text-note text-tertiary">When</span>
            <textarea data-testid="rule-when" rows={1} className={`${FIELD} text-body text-muted-foreground`} value={when} maxLength={500} aria-label="When it applies, and when not" placeholder="Any time" onChange={(event) => setWhen(event.target.value)} />
          </label>
        </div>
        <Segmented size="compact" aria-label="What the rule is about" options={KINDS} value={kind} onChange={setKind} />
        {rule?.quote || rule?.why ? (
          <section>
            <div className="flex items-center justify-between pb-2">
              <SectionLabel className="pb-0">Why</SectionLabel>
              {from && !isDirectorSessionPath(from) && director ? (
                <IconAction Icon={ArrowUpRightIcon} className="-mr-1.5" label="Open the chat it came from" onClick={() => { onClose(); director.openChat(from); }} />
              ) : null}
            </div>
            <div className="flex flex-col gap-1 rounded-xl bg-card px-4 py-3">
              {rule.quote ? <p className="break-words text-ui text-foreground">“{rule.quote}”</p> : null}
              {rule.why ? <p className="break-words text-ui text-tertiary">{rule.why}</p> : null}
            </div>
          </section>
        ) : null}
        {versions.length > 1 ? (
          <section data-testid="rule-versions">
            <SectionLabel>History</SectionLabel>
            <div className="divide-y divide-hairline rounded-xl bg-card px-4">
              {versions.map((version, at) => (
                <div key={version.seq} className="flex items-start gap-3 py-3">
                  <p className="min-w-0 flex-1 break-words text-ui text-muted-foreground">{version.text}</p>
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
