import { useCallback, useState } from "react";

import { Switch } from "@/components/ui/switch";
import { listOmpPlugins, writeOmpPlugin, type OmpPlugin } from "../../runtime/omp-admin";
import { Notice } from "../ui/Notice";
import { Row, RowGroup } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { OmpReadOnly, OmpSettingsState, useOmpSettingsData, useOmpToggleChange, type OmpSettingsPageProps } from "./omp-settings-data";

/** Manage installed plugins in the scope in which omp stores them. */
export function PluginsPage({ api, cwd, canManage }: OmpSettingsPageProps) {
  const [requestedScope, setScope] = useState<OmpPlugin["scope"]>("user");
  const scope = cwd ? requestedScope : "user";
  const project = scope === "project" ? cwd : undefined;
  const read = useCallback((signal: AbortSignal) => listOmpPlugins(api, project, signal), [api, project]);
  const { load, reload } = useOmpSettingsData(read);
  const { pending, error, change, clearError } = useOmpToggleChange();

  function toggle(plugin: OmpPlugin, enabled: boolean, feature?: string) {
    if (!canManage) return;
    void change(feature ? `${feature} for ${plugin.name}` : plugin.name, () => writeOmpPlugin(api, {
      name: plugin.name, enabled, scope, ...(project ? { cwd: project } : {}), ...(feature ? { feature } : {}),
    }), reload);
  }

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="omp-plugins-page">
      <Segmented
        aria-label="Plugin scope"
        value={scope}
        testId="omp-plugins-scope"
        options={[
          { value: "user", label: "All projects", disabled: pending !== null },
          { value: "project", label: "This project", disabled: !cwd || pending !== null },
        ]}
        onChange={(next) => { clearError(); setScope(next); }}
      />
      {!cwd ? <p className="text-meta text-muted-foreground">Open Settings from a conversation to see its project plugins.</p> : null}
      {!canManage ? <OmpReadOnly subject="plugins" /> : null}
      <p className="text-meta text-muted-foreground">omp can reload plugins without restarting.</p>
      {pending ? <p className="text-meta text-muted-foreground" role="status">Updating {pending}…</p> : null}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <OmpSettingsState load={load} reload={reload} loadingLabel="Loading plugins">
        {({ plugins }) => {
          const visible = plugins.filter((plugin) => plugin.scope === scope);
          return (
            <RowGroup inset title="Installed plugins">
              {visible.length === 0 ? <Row title="No plugins installed in this scope" /> : visible.map((plugin) => (
                <div key={plugin.name} data-testid={`omp-plugin-${plugin.name}`}>
                  <Row
                    title={plugin.name}
                    subtitle={[plugin.version, plugin.description].filter(Boolean).join(" · ")}
                    trailing={canManage ? (
                      <Switch aria-label={plugin.name} checked={plugin.enabled} disabled={pending !== null} onCheckedChange={(enabled) => toggle(plugin, enabled)} />
                    ) : plugin.enabled ? "On" : "Off"}
                  />
                  {plugin.features?.map((feature) => (
                    <Row
                      key={feature.name}
                      className="pl-8"
                      title={feature.name}
                      subtitle="Plugin feature"
                      trailing={canManage && scope === "user" ? (
                        <Switch aria-label={`${feature.name} for ${plugin.name}`} checked={feature.enabled} disabled={pending !== null} onCheckedChange={(enabled) => toggle(plugin, enabled, feature.name)} />
                      ) : feature.enabled ? "On" : "Off"}
                    />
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
