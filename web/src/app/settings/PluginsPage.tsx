import { PuzzleIcon } from "lucide-react";
import { useCallback, useState } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import { fetchOmpPluginsConditional, writeOmpPlugin, type OmpPlugin } from "../../runtime/omp-admin";
import { mutateResourceOptimistic, resourceKeys } from "../../runtime/resource-cache";
import { EmptyState } from "../ui/EmptyState";
import { Notice } from "../ui/Notice";
import { Row, RowGroup, RowTile, SwitchRow } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { OmpReadOnly, OmpSettingsState, useCachedOmpSettingsData, useOmpToggleChange, type OmpSettingsPageProps } from "./omp-settings-data";

/** Manage installed omp extensions in the scope in which omp stores them. */
export function PluginsPage({ api, cwd, canManage }: OmpSettingsPageProps) {
  const token = readPairingToken();
  const [requestedScope, setScope] = useState<OmpPlugin["scope"]>("user");
  const scope = cwd ? requestedScope : "user";
  const project = scope === "project" ? cwd : undefined;
  const cacheKey = resourceKeys.ompPlugins(project);
  const read = useCallback(
    (signal: AbortSignal, etag?: string) => fetchOmpPluginsConditional(api, project, signal, etag),
    [api, project],
  );
  const { load, reload } = useCachedOmpSettingsData(cacheKey, read, { persist: !project });
  const { pending, error, change, clearError } = useOmpToggleChange();

  function toggle(plugin: OmpPlugin, enabled: boolean, feature?: string) {
    if (!canManage) return;
    void change(
      feature ? `${feature} for ${plugin.name}` : plugin.name,
      () =>
        mutateResourceOptimistic<{ ok: true; plugins: OmpPlugin[] }, unknown>(
          token,
          cacheKey,
          (current) => ({
            ...current,
            plugins: current.plugins.map((item) => {
              if (item.name !== plugin.name || item.scope !== plugin.scope) return item;
              if (!feature) return { ...item, enabled };
              return {
                ...item,
                features: item.features?.map((f) => (f.name === feature ? { ...f, enabled } : f)),
              };
            }),
          }),
          () =>
            writeOmpPlugin(api, {
              name: plugin.name,
              enabled,
              scope,
              ...(project ? { cwd: project } : {}),
              ...(feature ? { feature } : {}),
            }),
          { persist: !project },
        ),
      reload,
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="omp-plugins-page">
      {cwd ? (
        <Segmented
          aria-label="Plugin scope"
          value={scope}
          testId="omp-plugins-scope"
          options={[
            { value: "user", label: "All projects", disabled: pending !== null },
            { value: "project", label: "This project", disabled: pending !== null },
          ]}
          onChange={(next) => { clearError(); setScope(next); }}
        />
      ) : null}
      {!canManage ? <OmpReadOnly subject="plugins" /> : null}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <OmpSettingsState load={load} reload={reload} loadingLabel="Loading plugins">
        {({ plugins }) => {
          const visible = plugins.filter((plugin) => plugin.scope === scope);
          if (visible.length === 0) {
            return (
              <EmptyState
                icon={<PuzzleIcon />}
                title="No plugins installed"
                description={scope === "project" ? "This project doesn’t declare any omp plugins." : "Plugins installed in omp appear here."}
              />
            );
          }
          return (
            <RowGroup inset>
              {visible.map((plugin) => (
                <div key={plugin.name} data-testid={`omp-plugin-${plugin.name}`}>
                  {canManage ? (
                    <SwitchRow
                      leadingSize="sm-tile"
                      leading={<RowTile tone="page"><PuzzleIcon aria-hidden /></RowTile>}
                      title={
                        <span className="inline-flex max-w-full items-baseline gap-1.5">
                          <span className="truncate font-medium">{plugin.name}</span>
                          {plugin.version ? <span className="shrink-0 font-mono text-code text-tertiary">{plugin.version}</span> : null}
                        </span>
                      }
                      subtitle={plugin.description}
                      checked={plugin.enabled}
                      disabled={pending !== null}
                      ariaLabel={plugin.name}
                      onCheckedChange={(enabled) => toggle(plugin, enabled)}
                    />
                  ) : (
                    <Row
                      leadingSize="sm-tile"
                      leading={<RowTile tone="page"><PuzzleIcon aria-hidden /></RowTile>}
                      title={
                        <span className="inline-flex max-w-full items-baseline gap-1.5">
                          <span className="truncate font-medium">{plugin.name}</span>
                          {plugin.version ? <span className="shrink-0 font-mono text-code text-tertiary">{plugin.version}</span> : null}
                        </span>
                      }
                      subtitle={plugin.description}
                      trailing={plugin.enabled ? "On" : "Off"}
                    />
                  )}
                  {plugin.features?.map((feature) => (
                    canManage && scope === "user" ? (
                      <SwitchRow
                        key={feature.name}
                        className="pl-12"
                        title={<span className="text-muted-foreground">{feature.name}</span>}
                        checked={feature.enabled}
                        disabled={pending !== null}
                        ariaLabel={`${feature.name} for ${plugin.name}`}
                        onCheckedChange={(enabled) => toggle(plugin, enabled, feature.name)}
                      />
                    ) : (
                      <Row
                        key={feature.name}
                        className="pl-12"
                        title={<span className="text-muted-foreground">{feature.name}</span>}
                        trailing={feature.enabled ? "On" : "Off"}
                      />
                    )
                  ))}
                </div>
              ))}
            </RowGroup>
          );
        }}
      </OmpSettingsState>
    </div>
  );
}
