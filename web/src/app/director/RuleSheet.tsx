import { useState, type JSX } from "react";

import { haptic } from "@/platform/haptic";
import { relativeTime } from "../session-format";
import { Segmented } from "../ui/Segmented";
import { BottomSheet, SectionLabel } from "../ui/Sheet";
import { useDirector } from "./DirectorScope";
import { isDirectorSessionPath } from "./director-state";
import { TextAction } from "./TextAction";
import { changeVerb, useMemoryChange, versionBefore, type DirectorMemory, type DirectorRule, type RuleKind } from "./knowledge";

const KINDS = [
  { value: "prompting", label: "Agents" },
  { value: "you", label: "Me" },
  { value: "fact", label: "Facts" },
] as const satisfies readonly { value: RuleKind; label: string }[];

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
    if (await change({ action: rule.state === "suggested" ? "dismiss" : "remove", id: rule.id, seen: rule.seq })) onClose();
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
      headerActions={inForce && !changed ? undefined : (
        <TextAction tone="accent" data-testid="rule-save" className="mr-4 text-ui" disabled={busy || !text.trim()} onClick={() => void save()}>
          {inForce ? "Save" : "Remember"}
        </TextAction>
      )}
    >
      <div className="flex flex-col gap-5 pb-6">
        <div className="flex flex-col divide-y divide-hairline">
          <textarea
            data-testid="rule-text"
            aria-label="What Director should do or know"
            placeholder="What should Director do or know?"
            rows={rule ? 1 : 2}
            className={`${FIELD} pb-3.5 text-title text-foreground`}
            value={text}
            maxLength={600}
            onChange={(event) => setText(event.target.value)}
          />
          <label className="flex flex-col gap-0.5 pt-3.5">
            <span className="text-meta text-tertiary">When it applies, and when not</span>
            <textarea data-testid="rule-when" rows={1} className={`${FIELD} text-body text-muted-foreground`} value={when} maxLength={500} placeholder="Always" onChange={(event) => setWhen(event.target.value)} />
          </label>
        </div>
        <Segmented size="compact" aria-label="What the rule is about" options={KINDS} value={kind} onChange={setKind} />
        {rule?.quote || rule?.why ? (
          <section className="flex flex-col gap-1.5">
            <SectionLabel>Why it is here</SectionLabel>
            {rule.quote ? <p className="text-ui text-muted-foreground">You said “{rule.quote}”</p> : null}
            {rule.why ? <p className="text-ui text-muted-foreground">{rule.why}</p> : null}
            {from && !isDirectorSessionPath(from) && director ? (
              <TextAction className="self-start" onClick={() => { onClose(); director.openChat(from); }}>
                Open the chat it came from
              </TextAction>
            ) : null}
          </section>
        ) : null}
        {versions.length > 1 ? (
          <section data-testid="rule-versions" className="flex flex-col gap-3">
            <SectionLabel>How it changed</SectionLabel>
            {versions.map((version, at) => (
              <div key={version.seq}>
                <div className="flex min-h-7 items-center gap-5">
                  <p className="min-w-0 flex-1 text-meta text-tertiary">
                    {changeVerb(version, versionBefore(memory, version.id, version.seq))} · {relativeTime(version.changed)}
                  </p>
                  {at > 0 ? <TextAction className="text-tertiary" disabled={busy} onClick={() => void back(version.seq)}>Go back</TextAction> : null}
                </div>
                <p className="break-words text-ui text-muted-foreground">{version.text}</p>
              </div>
            ))}
          </section>
        ) : null}
        {rule && (inForce || rule.state === "suggested") ? (
          <TextAction tone="danger" data-testid="rule-remove" disabled={busy} className="self-start" onClick={() => void remove()}>
            {inForce ? "Forget this rule" : "Don’t remember"}
          </TextAction>
        ) : null}
      </div>
    </BottomSheet>
  );
}
