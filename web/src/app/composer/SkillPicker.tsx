import { BookOpenIcon } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { OmpCommand } from "../commands/command-registry";
import { availableSkills } from "../../domain/skill-insertion";
import { Row, RowGroup } from "../ui/Row";
import { SearchField } from "../ui/SearchField";
import { BottomSheet, SheetEmpty } from "../ui/Sheet";

/** Selection edits the current draft; it never dispatches a command. */
export function SkillPicker({ open, onOpenChange, commands, onPick, returnFocus, catalogueNotice }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commands: OmpCommand[] | undefined;
  onPick: (command: OmpCommand) => void;
  returnFocus: () => HTMLElement | false;
  catalogueNotice?: ReactNode;
}) {
  const [query, setQuery] = useState("");
  useEffect(() => { if (open) setQuery(""); }, [open]);
  const skills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return availableSkills(commands).filter(skill => !q
      || `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(q));
  }, [commands, query]);
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} title="Insert skill" testId="skill-picker" returnFocus={returnFocus}>
      <SearchField value={query} onChange={setQuery} placeholder="Search" testId="skill-search" className="mb-3" />
      {catalogueNotice ?? (skills.length === 0 ? <SheetEmpty icon={<BookOpenIcon />} title={query ? "No results" : "No skills"} /> : (
        <RowGroup testId="skill-list">
          {skills.map(skill => (
            <Row
              key={skill.name}
              testId="skill-row"
              leading={<BookOpenIcon aria-hidden />}
              title={skill.name}
              subtitle={skill.description}
              onClick={() => onPick(skill)}
            />
          ))}
        </RowGroup>
      ))}
    </BottomSheet>
  );
}
