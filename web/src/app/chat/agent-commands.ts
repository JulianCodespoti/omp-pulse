/**
 * Running a command of the open chat: a row of the palette, a slash command that was typed, or the command a new chat was
 * started with. All of them end in `handlePaletteRun`.
 */
import { useCallback, useEffect, useMemo, type RefObject } from "react";

import { optionalCompactStyles, parseCompactionDraft, type CompactDraft } from "../../domain/composer-route";
import { deriveStats, sessionUsageReport } from "../../domain/session-stats";
import { readPairingToken } from "../../platform/browser-storage";
import { selectSessionCost } from "../../runtime/omp-store";
import { DaemonApi, isOwnershipError } from "../../runtime/rpc-client";
import type { CommandResult } from "../commands/CommandResultSheet";
import { classifyCommand, resolveDrill, type OmpCommand } from "../commands/command-registry";
import { openPalette, useProvideSlashCommands, type CommandSelection } from "../commands/palette";
import { seedDraft } from "../composer/use-draft";
import { showErrorToast, showToast } from "../Notices";
import { getCtxPercent, shortModel } from "../session-format";
import type { CommandResults } from "./command-results";
import type { OpenChat } from "./open-chat";
import type { StopAndFork } from "./stop-and-fork";

/** @param navigationRequest counts what leads to another chat, so that only the last one asked for opens (shared with forking) */
export function useAgentCommands(
  { controller, store, sessionPath, summary, messages, captureVisit, agentWorking }: OpenChat,
  commands: OmpCommand[],
  handleOpenPicker: (picker: NonNullable<OmpCommand["picker"]>) => void,
  openInput: (command: OmpCommand) => void,
  openCompact: (draft?: CompactDraft) => void,
  { setCommandResult, failCommand, showUsage, runCommandText }: CommandResults,
  { canStopAndFork, requestStopAndFork, forkConversation }: StopAndFork,
  navigationRequest: RefObject<number>,
  takeStartedCommand: ((sessionPath: string) => CommandSelection | null) | undefined,
) {
  const live = useMemo(() => {
    const model = summary
      ? (shortModel(summary.model as string | null | undefined) ?? undefined)
      : undefined;
    const ctx = summary ? getCtxPercent(summary) : null;
    return {
      model,
      contextPercent: typeof ctx === "number" ? ctx : undefined,
      agentWorking,
    };
  }, [summary, agentWorking]);
  const handlePaletteRun = useCallback(
    async (cmd: OmpCommand, subName?: string) => {
      const compact = parseCompactionDraft(cmd.name.replace(/^\/+/, "").toLowerCase(), subName ?? "", optionalCompactStyles([cmd]));
      if (compact && cmd.source === "builtin") { openCompact(compact); return; }
      // Resolve subcommands for any shape that carries them, including RPC rows.
      let effective: OmpCommand = cmd;
      if (subName) {
        const resolved = resolveDrill(cmd, subName);
        if (resolved) {
          effective = resolved;
        } else if (cmd.subcommands?.some((s) => s.name === subName)) {
          showToast("Unknown subcommand", "error");
          return;
        } else {
          // Preserve the terminal’s argument parsing for unlisted subcommands.
          effective = {
            ...cmd,
            name: `${cmd.name} ${subName}`,
            shape: "prompt" as const,
          };
        }
      } else if (cmd.shape === "drill") {
        // Drill without a sub selection is incomplete — the full palette
        // already handles this, but direct calls should be no-ops.
        return;
      }

      if (effective.shape === "pick" && effective.picker) {
        handleOpenPicker(effective.picker);
        return;
      }
      if (effective.shape === "compose") {
        openInput(effective);
        return;
      }
      if (effective.shape === "rpc" && effective.rpc) {
        if (!sessionPath) {
          // Two words say nothing — tell the user what is missing.
          showToast("No session open", "error");
          return;
        }
        const rpcName = effective.rpc;
        const commandTitle = `/${effective.name.replace(/^\/+/, "")}`;
        if (rpcName === "fork") {
          if (canStopAndFork) requestStopAndFork();
          else await forkConversation("idle", commandTitle);
          return;
        }
        if (rpcName === "clear_context") {
          try {
            await new DaemonApi(readPairingToken() ?? "").clearContext(sessionPath);
            showToast("Context cleared", "info");
            void controller.reloadHistory("changed");
          } catch (error) {
            showErrorToast(error);
          }
          return;
        }
        const changesSession = rpcName === "branch";
        const currentVisit = captureVisit();
        const request = changesSession ? ++navigationRequest.current : null;
        const currentNavigation = () => currentVisit() && request === navigationRequest.current;
        try {
          const token = readPairingToken() ?? "";
          const api = new DaemonApi(token);
          if (rpcName === "branch") {
            const msgs = await api.getBranchMessages(sessionPath);
            if (!currentNavigation()) return;
            if (!msgs.length) {
              setCommandResult({
                command: commandTitle,
                title: commandTitle,
                ok: false,
                message: "No user message to branch from",
              });
              return;
            }
            const entryId = msgs[msgs.length - 1]?.entryId ?? msgs[0]?.entryId;
            if (!entryId) {
              setCommandResult({
                command: commandTitle,
                title: commandTitle,
                ok: false,
                message: "No branch point",
              });
              return;
            }
            const res = await api.branch(sessionPath, entryId);
            if (!currentNavigation()) return;
            // omp hands back the text of the message you branched at so the
            // editor can restore it. Seed it as the new session's draft.
            seedDraft(res.sessionPath, res.text);
            setCommandResult({
              command: commandTitle,
              title: "Branched",
              ok: true,
              data: res,
              message: `Opened ${res.sessionPath}`,
            });
            showToast("Branched, opening new session");
            void controller.openSession(res.sessionPath);
            return;
          }
          if (rpcName === "set_fast_mode") {
            // /fast status uses OMP's printing command so Ultrafast is not
            // collapsed into the boolean used by on/off/toggle.
            const verb = subName?.toLowerCase();
            if (verb === "on") {
              const data = await api.rpc(sessionPath, rpcName, {
                enabled: true,
              });
              setCommandResult({
                command: "/fast on",
                title: "Fast mode on",
                ok: true,
                data,
                message: "Fast mode enabled",
              });
              showToast("Fast mode enabled");
              return;
            }
            if (verb === "off") {
              const data = await api.rpc(sessionPath, rpcName, {
                enabled: false,
              });
              setCommandResult({
                command: "/fast off",
                title: "Fast mode off",
                ok: true,
                data,
                message: "Fast mode disabled",
              });
              showToast("Fast mode disabled");
              return;
            }
            // Bare /fast or /fast toggle — toggle from current state.
            let current = false;
            try {
              const st = await api.getState(sessionPath);
              current = Boolean(
                (st as unknown as Record<string, unknown>).fastModeEnabled,
              );
            } catch {
              current = false;
            }
            const next = !current;
            const data = await api.rpc(sessionPath, rpcName, { enabled: next });
            setCommandResult({
              command: commandTitle,
              title: next ? "Fast mode on" : "Fast mode off",
              ok: true,
              data,
              message: next ? "Fast mode enabled" : "Fast mode disabled",
            });
            showToast(next ? "Fast mode enabled" : "Fast mode disabled");
            return;
          }
          if (commandTitle === "/usage") {
            const spend = selectSessionCost(store.getState());
            showUsage(sessionUsageReport({}, spend), () => api.rpc(sessionPath, rpcName, {}).then(
              (stats) => ({ data: sessionUsageReport(stats, spend), provenance: "live" as const }),
              (e: unknown) => {
                if (!isOwnershipError(e)) throw e;
                return { data: sessionUsageReport(deriveStats(messages), spend), provenance: "derived" as const };
              },
            ));
            return;
          }
          const data = await api.rpc(sessionPath, rpcName, {});
          if (!currentVisit()) return;
          const titleMap: Record<string, string> = {
            get_session_stats: "Usage",
            get_state: "Context",
          };
          const title = titleMap[rpcName] ?? commandTitle;
          const isStatsOrContext =
            rpcName === "get_session_stats" || rpcName === "get_state";
          const result: CommandResult = {
            command: commandTitle,
            title,
            ok: true,
            data: rpcName === "get_session_stats"
              ? sessionUsageReport(data, selectSessionCost(store.getState())) : data,
            ...(isStatsOrContext ? { provenance: "live" as const } : {}),
          };
          setCommandResult(result);
          return;
        } catch (e) {
          if (changesSession && !currentNavigation()) return;
          // /stats and /context must never surface an ownership error — fall back to local derived stats.
          const rpcFallsBack =
            rpcName === "get_session_stats" || rpcName === "get_state";
          if (rpcFallsBack && isOwnershipError(e)) {
            if (!currentVisit()) return;
            const derived = deriveStats(messages);
            const stats = rpcName === "get_session_stats"
              ? sessionUsageReport(derived, selectSessionCost(store.getState())) : derived;
            const derivedTitle = rpcName === "get_state" ? "Context" : "Usage";
            const result: CommandResult = {
              command: commandTitle,
              title: derivedTitle,
              ok: true,
              data: stats,
              provenance: "derived",
            };
            setCommandResult(result);
            return;
          }
          failCommand(commandTitle, e);
          return;
        }
      }
      if (effective.shape === "prompt") {
        if (!sessionPath) return;
        await runCommandText(effective.source, `/${effective.name.replace(/^\/+/, "")}`);
      }
    },
    [sessionPath, controller, store, captureVisit, handleOpenPicker, openInput, messages, showUsage,
      openCompact, canStopAndFork, requestStopAndFork, forkConversation, setCommandResult, failCommand, runCommandText],
  );
  useEffect(() => {
    if (!sessionPath) return;
    const selection = takeStartedCommand?.(sessionPath);
    if (selection) void handlePaletteRun(selection.command, selection.subcommand);
  }, [sessionPath, takeStartedCommand, handlePaletteRun]);

  // The menu and the header gauge open the same Usage surface as /usage.
  const openUsage = (): void => void handlePaletteRun(classifyCommand({ name: "usage", source: "builtin" }));

  const handleRunCommand = useCallback(
    (cmd: OmpCommand, subName?: string) => {
      // The inline slash palette lists top-level commands only and has no
      // subcommand UI, so a drill command arrives here with no subName and
      // handlePaletteRun returns immediately. Tapping /todo, /mcp, /memory,
      // /security, /marketplace, /ssh, /plugins and eight others did nothing at
      // all — no sheet, no toast, no feedback. Hand them to the full palette,
      // already drilled in, which is where the subcommand list lives.
      if (cmd.shape === "drill" && !subName) {
        openPalette(cmd);
        return;
      }
      void handlePaletteRun(cmd, subName);
    },
    [handlePaletteRun],
  );

  // The palette is mounted by App; this chat contributes its commands.
  const slashSource = useMemo(
    () => ({ commands, live, onRun: (cmd: OmpCommand, sub?: string) => void handlePaletteRun(cmd, sub) }),
    [commands, live, handlePaletteRun],
  );
  useProvideSlashCommands(slashSource);
  return { handlePaletteRun, handleRunCommand, openUsage };
}
