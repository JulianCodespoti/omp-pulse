// The slash commands and magic keywords a phone can use, and running a command.
import { modelSpeedState } from "./pulse-model-speed.ts";
import { type BridgeState, MAX_METADATA_BYTES, type OwnerSession } from "./pulse-control-types.ts";
import { BridgeError, type ControlReply, type ControlRequest, jsonResponse } from "./pulse-control-request.ts";
import { assertBoundSession, linkedOwnerSession, ownerHost, ownerSession } from "./pulse-control-session.ts";
import { sendFrame } from "./pulse-control-stream.ts";
import { admitTurn } from "./pulse-control-prompt.ts";

function promptConfig(session: OwnerSession, hostVersion: string | undefined) {
  const settings = session.settings;
  if (typeof settings?.rawValue !== "function" || typeof session.getEnabledToolNames !== "function") {
    throw new BridgeError("The desktop prompt configuration is unavailable in this omp version.", {
      status: 502, code: "prompt_config_unavailable",
    });
  }
  // Match modes/magic-keywords.ts. getEnabledToolNames includes bash-mounted
  // tool commands in omp 19.1; getActiveTools would hide keywords that use them.
  const rawValue = settings.rawValue.bind(settings);
  const enabled = (id: string) => {
    const value = rawValue({ segments: ["magicKeywords", id], definition: {} });
    return typeof value === "boolean" ? value : true;
  };
  if (!enabled("enabled")) return { magicKeywords: [] };
  const tools = session.getEnabledToolNames();
  const [, major, minor] = /^(\d+)\.(\d+)/.exec(hostVersion ?? "") ?? [];
  const chillax = Number(major) > 18 || (Number(major) === 18 && Number(minor) >= 17);
  const definitions = [
    { id: "ultrathink", word: "ultrathink", hue: [0, 330], requires: [] },
    ...(chillax ? [{ id: "chillax", word: "chillax", hue: [180, 235], requires: [] }] : []),
    { id: "orchestrate", word: "orchestrate", hue: [150, 280], requires: ["task"] },
    { id: "workflow", word: "workflowz", hue: [30, 150], requires: ["task", "eval"] },
    { id: "jevify", word: "jevify", hue: [300, 420], requires: ["eval"] },
  ];
  return {
    magicKeywords: definitions
      .filter((keyword) => enabled(keyword.id) && keyword.requires.every((tool) => tools.includes(tool)))
      .map(({ id, word, hue }) => ({ id, word, hue }))
  };
}

interface SlashCommandRow {
  name: string;
  aliases?: readonly string[];
  description?: string;
  source: "builtin" | "extension" | "skill" | "custom" | "mcp_prompt" | "file";
  input?: { hint: string };
  subcommands?: ReadonlyArray<{ name: string; description?: string; usage?: string }>;
}

type BuiltinCommandSpec = Omit<SlashCommandRow, "source" | "input"> & {
  handle?: unknown;
  acpDescription?: string;
  acpInputHint?: string;
  inlineHint?: string;
};

let builtinCatalogue: Promise<readonly SlashCommandRow[]> | undefined;

function readBuiltinCatalogue(): Promise<readonly SlashCommandRow[]> {
  // Keep the existing RPC entries (e.g. /model and /compact): getCommands
  // deliberately excludes all builtins. omp packages this named subpath for
  // extensions; it is optional so a host without it can still update plugins.
  builtinCatalogue ??= import("@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry")
    .then(({ BUILTIN_SLASH_COMMANDS_INTERNAL }: { BUILTIN_SLASH_COMMANDS_INTERNAL: readonly BuiltinCommandSpec[] }): SlashCommandRow[] =>
      BUILTIN_SLASH_COMMANDS_INTERNAL.filter((command) => command.handle).map((command) => {
        const hint = command.acpInputHint ?? command.inlineHint;
        return {
          name: command.name,
          aliases: command.aliases,
          description: command.acpDescription ?? command.description,
          subcommands: command.subcommands,
          input: hint ? { hint } : undefined,
          source: "builtin",
        };
      })
    ).catch(() => []);
  return builtinCatalogue;
}

async function readCommandsJson(state: BridgeState): Promise<string> {
  if (typeof state.api.getCommands !== "function") {
    throw new BridgeError("The desktop command catalogue is unavailable in this omp version.", {
      status: 502, code: "commands_unavailable",
    });
  }
  const builtins = await readBuiltinCatalogue();
  // Use file templates from the active owner rather than rediscovering its
  // project, and reserve builtin names and aliases as RPC does.
  const commands = [...builtins];
  const seen = new Set(builtins.flatMap(({ name, aliases }) => [name, ...(aliases ?? [])]));
  for (const { name, description, source, path } of state.api.getCommands()) {
    if (seen.has(name)) continue;
    seen.add(name);
    commands.push({
      name, ...(description !== undefined ? { description } : {}),
      source: source === "prompt" ? (path?.startsWith("mcp:") ? "mcp_prompt" : "custom") : source,
      input: { hint: "arguments" },
    });
  }
  for (const { name, description, argumentHint } of linkedOwnerSession(state)?.slashCommands ?? []) {
    if (seen.has(name)) continue;
    seen.add(name);
    commands.push({ name, description, source: "file", ...(argumentHint ? { input: { hint: argumentHint } } : {}) });
  }
  const json = JSON.stringify(commands);
  // Do not retain a catalogue too large for a settings RPC reply.
  if (Buffer.byteLength(json, "utf8") > MAX_METADATA_BYTES) {
    throw new BridgeError("The desktop command catalogue is too large for the link.", {
      status: 502, code: "commands_unavailable",
    });
  }
  return json;
}

export async function publishCommands(state: BridgeState): Promise<void> {
  const socket = state.socket;
  const binding = state.boundSessionPath;
  if (!socket || state.linkedAt === undefined || typeof state.api.getCommands !== "function") return;
  try {
    const commands = await readCommandsJson(state);
    if (state.socket !== socket || state.boundSessionPath !== binding || state.linkedAt === undefined) return;
    const frame = `{"type":"available_commands_update","commands":${commands}}`;
    if (frame === state.lastCommandsFrame) return;
    state.lastCommandsFrame = frame;
    sendFrame(state, socket, frame);
  } catch {
    // Optional metadata must not break the owner or its link. The RPC read
    // reports why the catalogue is unavailable.
  }
}

/**
 * Slash commands refused over the desktop link because they are internal to
 * Pulse or would switch/destroy the live terminal session behind the user's back.
 */
const BLOCKED_DESKTOP_SLASH = new Set([
  "switch",
  "fresh",
  "cd",
  "move",
  "exit",
  "quit",
  "new",
  "resume",
]);

function parseSlashCommand(text: string): { name: string; args: string } | undefined {
  const rest = text.startsWith("/") ? text.slice(1) : "";
  if (!rest) return undefined;
  let cut = 0;
  while (cut < rest.length && !/\s/.test(rest[cut]) && rest[cut] !== ":") cut++;
  const name = rest.slice(0, cut).toLowerCase();
  if (!name) return undefined;
  const tail = rest.slice(cut);
  const args = (tail.startsWith(":") ? tail.slice(1) : tail).trim();
  return { name, args };
}

/** Validate a slash command allowed to run through the desktop link. */
export function validConversationSlash(text: unknown): text is string {
  if (typeof text !== "string" || !text || text !== text.trim() || text.length > 4096) return false;
  if (/[\r\n\0]/.test(text)) return false;
  const parsed = parseSlashCommand(text);
  if (!parsed) return false;
  if (parsed.name.startsWith("pulse-")) return false;
  if (BLOCKED_DESKTOP_SLASH.has(parsed.name)) return false;
  if (parsed.name === "session") {
    const sub = parsed.args.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
    if (sub === "delete" || sub === "new" || sub === "switch") return false;
  }
  return true;
}

export async function runConversationSlash(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const text = request.params.text;
  if (!validConversationSlash(text)) throw new BridgeError("This desktop command is not available by phone.");
  const context = assertBoundSession(state, request.sessionPath);
  const session = ownerSession(state);
  let output = "";
  const appendOutput = (line: string) => {
    output += output ? `\n${line}` : line;
  };
  let acpResult: unknown = false;
  try {
    const { executeAcpBuiltinSlashCommand } = await state.loaders.loadAcpBuiltins();
    acpResult = await executeAcpBuiltinSlashCommand(text, {
      session,
      sessionManager: (session as unknown as { sessionManager?: unknown }).sessionManager ?? context.sessionManager,
      settings: session.settings,
      cwd: context.cwd,
      output: appendOutput,
      async refreshCommands() {
        await session.refreshSkillsAndCommands?.();
        void publishCommands(state);
      },
      async reloadPlugins() {
        await session.reloadMCPServers?.();
        await session.refreshSkillsAndCommands?.();
        void publishCommands(state);
      },
    });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (!/Cannot find (?:package|module)/i.test(message)) {
      throw new BridgeError(message || "The desktop could not run that command.");
    }
  }
  if (acpResult && typeof acpResult === "object") {
    const res = acpResult as { prompt?: unknown; agentInvoked?: unknown; failed?: unknown };
    if (res.failed) throw new BridgeError(output || "The desktop did not apply that command.");
    if (typeof res.prompt === "string" && res.prompt.trim()) {
      const { prompt } = res;
      if (typeof session.prompt !== "function") {
        throw new BridgeError("This desktop omp cannot dispatch slash-command prompts.");
      }
      await admitTurn(state, (admission) => session.prompt!(prompt, { streamingBehavior: "steer", ...admission }));
      return jsonResponse({ ok: true, data: { output, agentInvoked: true } });
    }
    return jsonResponse({ ok: true, data: { output, agentInvoked: res.agentInvoked === true } });
  }
  const parsed = parseSlashCommand(text);
  const extCmd = parsed ? session.extensionRunner?.getCommand?.(parsed.name) : undefined;
  if (extCmd && typeof extCmd.handler === "function") {
    await extCmd.handler(parsed!.args, context);
    return jsonResponse({ ok: true, data: { output, agentInvoked: false } });
  }
  throw new BridgeError("This desktop command is not available by phone.");
}

export async function readCommands(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const commands = await readCommandsJson(state);
  assertBoundSession(state, request.sessionPath);
  return { status: 200, json: `{"ok":true,"data":{"commands":${commands}}}` };
}

export async function readPromptConfig(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const api = await state.loadSpeed();
  const bound = assertBoundSession(state, request.sessionPath);
  const session = ownerSession(state);
  const base = promptConfig(session, ownerHost(state)?.VERSION);
  const fastModeTier = typeof session.isFastModeEnabled === "function" && typeof session.isUltrafastModeEnabled === "function"
    ? (session.isUltrafastModeEnabled() ? "ultrafast" : session.isFastModeEnabled() ? "fast" : "off")
    : undefined;
  const modelSpeed = modelSpeedState(session, bound.model, api);
  return jsonResponse({
    ok: true,
    data: {
      ...base,
      ...(fastModeTier !== undefined ? { fastModeTier } : {}),
      ...(modelSpeed !== undefined ? { modelSpeed } : {}),
    },
  });
}
