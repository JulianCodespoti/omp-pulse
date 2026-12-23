/** The slash commands of the open chat: read when it opens, and again whenever omp says that they changed. */
import { useEffect, useMemo, useState } from "react";

import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { OmpStoreApi } from "../../runtime/omp-store";
import {
  buildComposerCommands,
  normalizeRawCommands,
  type RpcAvailableSlashCommand,
} from "../commands/command-registry";
import { useStoreValue } from "../store-hooks";

export function useCommandCatalogue(controller: OmpSessionController, store: OmpStoreApi, sessionPath: string | null, planOn: boolean) {
  const [rawCommands, setRawCommands] = useState<RpcAvailableSlashCommand[]>(
    [],
  );
  useEffect(() => {
    if (!sessionPath) return;
    let cancelled = false;
    void controller.loadCommands().then((list) => {
      if (!cancelled) setRawCommands(normalizeRawCommands(list as unknown[]));
    });
    return () => {
      cancelled = true;
    };
  }, [controller, sessionPath]);
  // omp pushes the catalogue when its commands change (a reloaded plugin or
  // skill); the fetch above only runs when the session does.
  const pushedCommands = useStoreValue(store, (s) => s.availableCommands);
  useEffect(() => {
    if (pushedCommands) setRawCommands(normalizeRawCommands([...pushedCommands]));
  }, [pushedCommands]);
  // Native command names and aliases take precedence over project templates.
  const commands = useMemo(() => buildComposerCommands(rawCommands, planOn), [rawCommands, planOn]);
  return commands;
}
