import { BookOpenIcon, Trash2Icon } from "lucide-react";
import { useCallback, useState } from "react";

import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { readPairingToken } from "../../platform/browser-storage";
import {
  deleteOmpSkill,
  fetchOmpSkillDetailConditional,
  fetchOmpSkillsConditional,
  writeOmpSkill,
  type OmpSkill,
  type OmpSkillDetail,
} from "../../runtime/omp-admin";
import {
  mutateResourceOptimistic,
  resourceKeys,
  revalidateResource,
  useCachedResource,
  useDelayedLoading,
} from "../../runtime/resource-cache";
import type { DaemonApi } from "../../runtime/rpc-client";
import { showToast } from "../Notices";
import { EmptyState } from "../ui/EmptyState";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup, RowTile, SwitchRow } from "../ui/Row";
import { SearchField } from "../ui/SearchField";
import { BottomSheet, ConfirmSheet, SheetError, SheetLoading } from "../ui/Sheet";
import { OmpReadOnly, OmpSettingsState, useCachedOmpSettingsData, useOmpToggleChange, type OmpSettingsPageProps } from "./omp-settings-data";

function formatSkillSource(source: string): string {
  const lower = source.toLowerCase();
  if (lower === "native:user" || lower === "user") return "User";
  if (lower === "native:project" || lower === "project") return "Project";
  if (lower.startsWith("custom")) return "Custom";
  if (lower.startsWith("plugin") || lower.includes("marketplace")) return "Plugin";
  if (lower === "omp settings") return "Disabled";
  return source;
}

/** Strip YAML frontmatter when rendering a SKILL.md for reading. */
function stripFrontmatter(markdown: string): string {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return match ? markdown.slice(match[0].length).trimStart() : markdown;
}

/** List, inspect, toggle, and delete omp skills. */
export function SkillsPage({ api, cwd, canManage }: OmpSettingsPageProps) {
  const token = readPairingToken();
  const cacheKey = resourceKeys.ompSkills(cwd);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<OmpSkill | null>(null);
  const read = useCallback(
    (signal: AbortSignal, etag?: string) => fetchOmpSkillsConditional(api, cwd, signal, etag),
    [api, cwd],
  );
  const { load, reload } = useCachedOmpSettingsData(cacheKey, read, { persist: !cwd });
  const { pending, error, change } = useOmpToggleChange();
  const search = query.trim().toLowerCase();

  function prefetchSkill(skill: OmpSkill) {
    const key = resourceKeys.ompSkillDetail(skill.name, cwd);
    void revalidateResource<{ ok: true; skill: OmpSkillDetail }>(
      token,
      key,
      (signal, etag) => fetchOmpSkillDetailConditional(api, skill.name, cwd, signal, etag),
    ).catch(() => undefined);
  }

  function toggle(skill: OmpSkill, enabled: boolean) {
    if (!canManage) return;
    setSelected((current) => (current?.name === skill.name ? { ...current, enabled } : current));
    void change(
      skill.name,
      () =>
        mutateResourceOptimistic<{ ok: true; skills: OmpSkill[] }, unknown>(
          token,
          cacheKey,
          (current) => ({
            ...current,
            skills: current.skills.map((item) =>
              item.name === skill.name ? { ...item, enabled } : item,
            ),
          }),
          () => writeOmpSkill(api, { name: skill.name, enabled, scope: "global", ...(cwd ? { cwd } : {}) }),
          { persist: !cwd },
        ).catch((cause) => {
          setSelected((current) =>
            current?.name === skill.name ? { ...current, enabled: skill.enabled } : current,
          );
          throw cause;
        }),
      reload,
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="omp-skills-page">
      <SearchField
        value={query}
        onChange={setQuery}
        placeholder="Search skills"
        ariaLabel="Search skills"
        testId="omp-skills-search"
      />
      {!canManage ? <OmpReadOnly subject="skills" /> : null}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <OmpSettingsState load={load} reload={reload} loadingLabel="Loading skills">
        {({ skills }) => {
          const matches = search
            ? skills.filter((skill) =>
                [skill.name, skill.description, formatSkillSource(skill.source), skill.source]
                  .some((text) => text?.toLowerCase().includes(search)),
              )
            : skills;
          if (matches.length === 0) {
            return (
              <EmptyState
                icon={<BookOpenIcon />}
                title={search ? "No matching skills" : "No skills found"}
                description={search ? `Nothing matched “${query.trim()}”.` : "Skills installed in ~/.omp/agent/skills appear here."}
                action={search ? { label: "Clear search", onClick: () => setQuery("") } : undefined}
              />
            );
          }
          return (
            <RowGroup inset>
              {matches.map((skill) => (
                <div key={skill.name} data-testid={`omp-skill-${skill.name}`} className="flex items-stretch">
                  <Row
                    className="min-w-0 flex-1"
                    leadingSize="sm-tile"
                    leading={
                      <RowTile tone="page" className={skill.enabled ? undefined : "opacity-55"}>
                        <BookOpenIcon aria-hidden />
                      </RowTile>
                    }
                    title={
                      <span className="inline-flex max-w-full items-center gap-1.5">
                        <span className={skill.enabled ? "truncate font-medium" : "truncate font-medium text-muted-foreground"}>
                          {skill.name}
                        </span>
                        <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {formatSkillSource(skill.source)}
                        </span>
                      </span>
                    }
                    subtitle={skill.description}
                    onPointerDown={() => prefetchSkill(skill)}
                    onClick={() => setSelected(skill)}
                  />
                  {canManage ? (
                    <div className="flex shrink-0 items-center pr-4">
                      <Switch
                        aria-label={skill.name}
                        checked={skill.enabled}
                        disabled={pending !== null}
                        onCheckedChange={(enabled) => toggle(skill, enabled)}
                      />
                    </div>
                  ) : (
                    <span className="flex shrink-0 items-center pr-4 text-meta text-muted-foreground">
                      {skill.enabled ? "On" : "Off"}
                    </span>
                  )}
                </div>
              ))}
            </RowGroup>
          );
        }}
      </OmpSettingsState>

      {selected ? (
        <SkillDetailSheet
          skill={selected}
          api={api}
          cwd={cwd}
          canManage={canManage}
          busy={pending !== null}
          onToggle={(enabled) => toggle(selected, enabled)}
          onDeleted={() => {
            showToast(`Deleted ${selected.name}`, "success");
            setSelected(null);
            reload();
          }}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </div>
  );
}

function SkillDetailSheet({
  skill,
  api,
  cwd,
  canManage,
  busy,
  onToggle,
  onDeleted,
  onClose,
}: {
  skill: OmpSkill;
  api: DaemonApi;
  cwd?: string;
  canManage: boolean;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const token = readPairingToken();
  const detailKey = resourceKeys.ompSkillDetail(skill.name, cwd);
  const readDetail = useCallback(
    (signal: AbortSignal, etag?: string) => fetchOmpSkillDetailConditional(api, skill.name, cwd, signal, etag),
    [api, skill.name, cwd],
  );
  const { data: detailReply, error: rawError, loading, reload: reloadDetail } = useCachedResource<{ ok: true; skill: OmpSkillDetail }>(
    token,
    detailKey,
    readDetail,
    { staleMs: 0 },
  );
  const showLoading = useDelayedLoading(loading, 120);
  const detail = detailReply?.skill ?? null;
  const loadError = rawError !== undefined ? humanizeDaemonError(rawError) : null;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const removable = canManage && (detail?.removable ?? skill.removable === true);
  const bodyMarkdown = detail ? stripFrontmatter(detail.content) : "";

  async function handleDelete() {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await mutateResourceOptimistic<{ ok: true; skills: OmpSkill[] }, unknown>(
        token,
        resourceKeys.ompSkills(cwd),
        (current) => ({
          ...current,
          skills: current.skills.filter((item) => item.name !== skill.name),
        }),
        () => deleteOmpSkill(api, { name: skill.name, ...(cwd ? { cwd } : {}) }),
        { persist: !cwd },
      );
      setConfirmDelete(false);
      onDeleted();
    } catch (cause: unknown) {
      setDeleteError(humanizeDaemonError(cause));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <BottomSheet
        open
        onOpenChange={(open) => { if (!open && !deleting) onClose(); }}
        title={skill.name}
        testId="omp-skill-detail"
        headerActions={
          removable ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="omp-skill-delete"
              aria-label="Delete skill"
              title="Delete skill"
              disabled={busy || deleting}
              onClick={() => { setDeleteError(null); setConfirmDelete(true); }}
              className="size-[44px] text-danger hover:bg-danger-tint hover:text-danger"
            >
              <Trash2Icon aria-hidden className="size-4.5" strokeWidth={1.6} />
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-4">
          <RowGroup inset="sheet">
            {canManage ? (
              <SwitchRow
                title="Enabled"
                checked={skill.enabled}
                disabled={busy || deleting}
                ariaLabel={`Enable ${skill.name}`}
                onCheckedChange={onToggle}
              />
            ) : (
              <Row title="Status" trailing={skill.enabled ? "On" : "Off"} />
            )}
          </RowGroup>

          <RowGroup inset="sheet">
            {showLoading ? (
              <SheetLoading label="Loading skill…" />
            ) : loading ? null : loadError ? (
              <div className="px-4 py-2">
                <SheetError message={loadError} onRetry={reloadDetail} />
              </div>
            ) : bodyMarkdown.trim() ? (
              <div className="px-4 py-3 text-body" data-testid="omp-skill-markdown">
                <Markdown>{bodyMarkdown}</Markdown>
                {detail?.truncated ? (
                  <p className="mt-3 text-meta text-muted-foreground">Showing the first 256 KB of SKILL.md.</p>
                ) : null}
              </div>
            ) : (
              <p className="px-4 py-3 text-meta text-muted-foreground">No instructions.</p>
            )}
          </RowGroup>
        </div>
      </BottomSheet>

      <ConfirmSheet
        open={confirmDelete}
        onOpenChange={(open) => { if (!open && !deleting) setConfirmDelete(false); }}
        title={`Delete ${skill.name}?`}
        description="This permanently removes the skill folder from your computer."
        confirmLabel="Delete"
        busy={deleting}
        busyLabel="Deleting…"
        onConfirm={() => void handleDelete()}
        testId="omp-skill-delete-confirm"
      >
        {deleteError ? <Notice tone="danger">{deleteError}</Notice> : null}
      </ConfirmSheet>
    </>
  );
}
