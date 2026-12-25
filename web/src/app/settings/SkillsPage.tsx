import { BookOpenIcon, FolderIcon, PowerIcon, Trash2Icon } from "lucide-react";
import { useCallback, useState } from "react";

import { Markdown } from "@/components/markdown";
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
import { Chip } from "../ui/Chip";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup, SwitchRow } from "../ui/Row";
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
        placeholder="Search"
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
                description={search ? undefined : "They live in ~/.omp/agent/skills"}
                action={search ? { label: "Clear search", onClick: () => setQuery("") } : undefined}
              />
            );
          }
          return (
            <RowGroup>
              {matches.map((skill) => (
                <Row
                  key={skill.name}
                  testId={`omp-skill-${skill.name}`}
                  leading={<BookOpenIcon className={skill.enabled ? undefined : "text-tertiary"} />}
                  title={
                    <span className="inline-flex max-w-full items-center gap-2">
                      <span className={skill.enabled ? "truncate" : "truncate text-tertiary"}>{skill.name}</span>
                      <Chip>{formatSkillSource(skill.source)}</Chip>
                    </span>
                  }
                  subtitle={skill.description}
                  onPointerDown={() => prefetchSkill(skill)}
                  onClick={() => setSelected(skill)}
                  actions={canManage ? (
                    <Switch
                      aria-label={skill.name}
                      checked={skill.enabled}
                      disabled={pending !== null}
                      onCheckedChange={(enabled) => toggle(skill, enabled)}
                    />
                  ) : (
                    <span className="text-row text-tertiary">{skill.enabled ? "On" : "Off"}</span>
                  )}
                />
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
            <IconAction
              Icon={Trash2Icon}
              label="Delete skill"
              data-testid="omp-skill-delete"
              className="mr-1.5"
              disabled={busy || deleting}
              onClick={() => { setDeleteError(null); setConfirmDelete(true); }}
            />
          ) : undefined
        }
      >
        <div className="flex flex-col gap-6">
          {skill.description ? <p className="text-ui text-muted-foreground">{skill.description}</p> : null}
          <RowGroup>
            {canManage ? (
              <SwitchRow
                leading={<PowerIcon />}
                title="On"
                checked={skill.enabled}
                disabled={busy || deleting}
                ariaLabel={`Enable ${skill.name}`}
                onCheckedChange={onToggle}
              />
            ) : (
              <Row leading={<PowerIcon />} title="On" trailing={skill.enabled ? "Yes" : "No"} />
            )}
            <Row leading={<FolderIcon />} title="From" trailing={formatSkillSource(skill.source)} />
          </RowGroup>

          <>
            {showLoading ? (
              <SheetLoading label="Loading skill…" />
            ) : loading ? null : loadError ? (
              <SheetError message={loadError} onRetry={reloadDetail} />
            ) : bodyMarkdown.trim() ? (
              <div className="rounded-xl bg-card px-4 py-2 text-body [&_:is(ul,ol)]:pl-5" data-testid="omp-skill-markdown">
                <Markdown>{bodyMarkdown}</Markdown>
                {detail?.truncated ? (
                  <p className="mt-3 text-note text-tertiary">First 256 KB</p>
                ) : null}
              </div>
            ) : (
              <p className="text-note text-tertiary">No instructions</p>
            )}
          </>
        </div>
      </BottomSheet>

      <ConfirmSheet
        open={confirmDelete}
        onOpenChange={(open) => { if (!open && !deleting) setConfirmDelete(false); }}
        title={`Delete ${skill.name}?`}
        description="Its folder is deleted from your computer. This can’t be undone."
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
