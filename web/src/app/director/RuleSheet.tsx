import { useState, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { haptic } from "@/platform/haptic";
import { relativeTime } from "../session-format";
import { Segmented } from "../ui/Segmented";
import { BottomSheet, SectionLabel, SheetFooter } from "../ui/Sheet";
import { useDirector } from "./DirectorScope";
import { dotButtonStyle, isDirectorSessionPath } from "./director-state";
import { changeVerb, useMemoryChange, versionBefore, type DirectorMemory, type DirectorRule, type RuleKind } from "./knowledge";

const KINDS = [
  { value: "prompting", label: "Agents" },
  { value: "you", label: "Me" },
  { value: "fact", label: "Facts" },
] as const satisfies readonly { value: RuleKind; label: string }[];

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
      footer={
        <SheetFooter>
          <Button style={dotButtonStyle(director?.accent)} data-testid="rule-save" disabled={busy || !text.trim() || (inForce && !changed)} onClick={() => void save()}>
            {inForce ? "Save" : "Remember"}
          </Button>
          {rule && (inForce || rule.state === "suggested") ? (
            <Button variant="ghost" data-testid="rule-remove" disabled={busy} className="text-danger" onClick={() => void remove()}>
              {inForce ? "Forget this rule" : "Don’t remember"}
            </Button>
          ) : null}
        </SheetFooter>
      }
    >
      <div className="flex flex-col gap-4 pb-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-meta font-medium text-muted-foreground">What Director should do or know</span>
          <Textarea data-testid="rule-text" value={text} maxLength={600} onChange={(event) => setText(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-meta font-medium text-muted-foreground">When it applies, and when not</span>
          <Textarea data-testid="rule-when" value={when} maxLength={500} placeholder="Always" onChange={(event) => setWhen(event.target.value)} />
        </label>
        <div className="flex flex-col gap-1.5">
          <span className="text-meta font-medium text-muted-foreground">About</span>
          <Segmented aria-label="What the rule is about" options={KINDS} value={kind} onChange={setKind} />
        </div>
        {rule?.quote || rule?.why ? (
          <section className="flex flex-col gap-1.5">
            <SectionLabel>Why it is here</SectionLabel>
            {rule.quote ? <p className="text-ui text-foreground">You said: “{rule.quote}”</p> : null}
            {rule.why ? <p className="text-ui text-muted-foreground">{rule.why}</p> : null}
            {from && !isDirectorSessionPath(from) && director ? (
              <Button variant="ghost" size="sm" className="-ml-3 self-start" onClick={() => { onClose(); director.openChat(from); }}>
                Open the chat it came from
              </Button>
            ) : null}
          </section>
        ) : null}
        {versions.length > 1 ? (
          <section data-testid="rule-versions" className="flex flex-col gap-3">
            <SectionLabel>How it changed</SectionLabel>
            {versions.map((version, at) => (
              <div key={version.seq} className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-meta text-muted-foreground">
                    {changeVerb(version, versionBefore(memory, version.id, version.seq))} · {relativeTime(version.changed)}
                  </p>
                  <p className="break-words text-ui text-foreground">{version.text}</p>
                </div>
                {at > 0 ? (
                  <Button size="sm" disabled={busy} onClick={() => void back(version.seq)}>Go back</Button>
                ) : null}
              </div>
            ))}
          </section>
        ) : null}
      </div>
    </BottomSheet>
  );
}
