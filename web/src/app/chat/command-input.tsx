/** The sheet that asks for the text a command needs, and what is done with it. */
import { useCallback, useState } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { DaemonApi } from "../../runtime/rpc-client";
import { requiresArgument, type OmpCommand } from "../commands/command-registry";
import { showToast } from "../Notices";
import { sessionTitle } from "../session-format";
import { LazyMount } from "../ui/LazyMount";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import type { CommandResults } from "./command-results";
import type { OpenChat } from "./open-chat";

// Dynamic on purpose: sheets are code-split so the first load stays inside the
// perf budget (scripts/deploy/verify-perf.mjs); a static import would pull this in eagerly.
const LazyCommandInputSheet = lazy(async () => {
  const module = await import("../commands/CommandInputSheet");
  return { default: module.CommandInputSheet };
});

export function useCommandInput(
  store: OmpStoreApi,
  sessionPath: string | null,
  summary: OpenChat["summary"],
  { setCommandResult, failCommand, runCommandText }: CommandResults,
) {
  const [inputOpen, setInputOpen] = useState(false);
  const [inputCmd, setInputCmd] = useState<OmpCommand | null>(null);
  const [inputSub, setInputSub] = useState<{
    name: string;
    description?: string;
    usage?: string;
  } | null>(null);
  const openInput = useCallback((command: OmpCommand) => {
    setInputCmd(command);
    setInputSub(null);
    setInputOpen(true);
  }, []);
  const handleInputSubmit = useCallback(
    async (text: string) => {
      if (!inputCmd) return;
      const trimmed = text.trim();
      // An empty submit is legitimate when every argument is optional — the
      // sheet only allows it in that case, and refusing here would silently
      // swallow /advisor dump and /todo done.
      if (!trimmed && requiresArgument(inputCmd.hint)) return;
      if (inputCmd.rpc) {
        if (!sessionPath) return;
        const rpcName = inputCmd.rpc;
        const commandTitle = `/${inputCmd.name.replace(/^\/+/, "")}`;
        try {
          const api = new DaemonApi(readPairingToken() ?? "");
          if (rpcName === "set_session_name") {
            await api.rpc(sessionPath, rpcName, { name: trimmed });
            // The header follows at once; the listing catches up on its own
            // refresh (and the transcript's title_change entry agrees).
            store.getState().setSessionTitle(sessionPath, trimmed);
            showToast(`Renamed to “${trimmed}”`, "success");
          } else {
            const data = await api.rpc(sessionPath, rpcName, { name: trimmed });
            setCommandResult({
              command: commandTitle,
              title: commandTitle,
              ok: true,
              data,
            });
          }
        } catch (e) {
          failCommand(commandTitle, e);
        }
        return;
      }
      // Same as the prompt branch: builtins with a hint reach the model through
      // the RPC prompt path too, so there is no source to gate on. /review,
      // /handoff and /export used to collect your text and then refuse to send.
      if (!sessionPath) return;
      await runCommandText(inputCmd.source, `/${inputCmd.name.replace(/^\/+/, "")} ${trimmed}`.trim());
    },
    [inputCmd, sessionPath, store, setCommandResult, failCommand, runCommandText],
  );
  const sheet = (
    <LazyMount open={inputOpen} onClose={() => setInputOpen(false)}>
      <LazyCommandInputSheet
        open={inputOpen}
        onOpenChange={setInputOpen}
        command={inputCmd}
        subcommand={inputSub}
        // Rename starts from the current title so a small fix is one edit, not a retype.
        initialValue={inputCmd?.name === "rename" && !inputSub && summary ? sessionTitle(summary) : undefined}
        onSubmit={handleInputSubmit}
      />
    </LazyMount>
  );
  return { inputOpen, openInput, sheet };
}
