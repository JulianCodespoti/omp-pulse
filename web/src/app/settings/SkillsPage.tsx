import { useCallback, useState } from "react";

import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { listOmpSkills, writeOmpSkill, type OmpSkill } from "../../runtime/omp-admin";
import { Notice } from "../ui/Notice";
import { Row, RowGroup } from "../ui/Row";
import { OmpReadOnly, OmpSettingsState, useOmpSettingsData, useOmpToggleChange, type OmpSettingsPageProps } from "./omp-settings-data";

/** List skills available in this context and edit their all-projects enablement. */
export function SkillsPage({ api, cwd, canManage }: OmpSettingsPageProps) {
  const [query, setQuery] = useState("");
  const read = useCallback((signal: AbortSignal) => listOmpSkills(api, cwd, signal), [api, cwd]);
  const { load, reload } = useOmpSettingsData(read);
  const { pending, error, change } = useOmpToggleChange();
  const search = query.trim().toLowerCase();

  function toggle(skill: OmpSkill, enabled: boolean) {
    if (!canManage) return;
    void change(skill.name, () => writeOmpSkill(api, { name: skill.name, enabled, scope: "global", ...(cwd ? { cwd } : {}) }), reload);
  }

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="omp-skills-page">
      <Input type="search" aria-label="Search skills" placeholder="Search skills" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
      {canManage ? <p className="text-meta text-muted-foreground">Changes apply to all projects.</p> : <OmpReadOnly subject="skills" />}
      {pending ? <p className="text-meta text-muted-foreground" role="status">Updating {pending}…</p> : null}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <OmpSettingsState load={load} reload={reload} loadingLabel="Loading skills">
        {({ skills }) => {
          const matches = search ? skills.filter((skill) => [skill.name, skill.description, skill.source].some((text) => text?.toLowerCase().includes(search))) : skills;
          return (
            <RowGroup inset title="Available skills">
              {matches.length === 0 ? <Row title={search ? "No matching skills" : "No skills found"} /> : matches.map((skill) => (
                <Row
                  key={skill.name}
                  testId={`omp-skill-${skill.name}`}
                  title={skill.name}
                  subtitle={[skill.description, skill.source].filter(Boolean).join(" · ")}
                  trailing={canManage ? (
                    <Switch aria-label={skill.name} checked={skill.enabled} disabled={pending !== null} onCheckedChange={(enabled) => toggle(skill, enabled)} />
                  ) : skill.enabled ? "On" : "Off"}
                />
              ))}
            </RowGroup>
          );
        }}
      </OmpSettingsState>
    </div>
  );
}
