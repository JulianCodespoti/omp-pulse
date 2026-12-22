import type { TranscriptQuality } from "./voice-intent";

/**
 * Where a composer submission goes. The omp TUI treats leading shapes
 * specially and RPC `prompt` treats none of them, so the phone
 * has to decide before the text leaves the device:
 *
 * - `!cmd` / `!!cmd`: a user shell command (RPC `bash`). As prose the model
 *   spent a whole turn re-running it. `!!` keeps the output out of the
 *   conversation's context.
 * - `/builtin args`: omp's text handler prints `command_output`, which only the
 *   printing `/api/command` path collects. Through `/api/prompt` the output
 *   had nowhere to go.
 * - `/btw …` (or `?…`) and `/goal …`: TUI-only as text, but each has a real
 *   RPC and a phone sheet. Other phone-added rows for TUI-only commands
 *   (`native`, e.g. `/tree`, `/new`) run their phone action instead of reaching omp.
 *
 * Skills, prompt templates and extension commands stay on the prompt path:
 * omp expands them into a message for the agent. The catalogue passed in is
 * the live `get_available_commands` list, never a hard-coded set, so a builtin
 * omp adds tomorrow routes correctly without a client release.
 */

export type CatalogueCommand = {
  name: string;
  aliases?: readonly string[];
  source?: string;
  native?: boolean;
  subcommands?: readonly { name: string }[];
};

export type FocusedCompactStyle = "auto" | "remote" | "handoff" | "soft" | "smolscan" | "spotlight";
export type CompactStyle = FocusedCompactStyle | "snapcompact" | "shake";
export type ShakeKind = "elide" | "images" | "thinking";
export type CompactDraft = { style: CompactStyle; focus?: string; shake?: ShakeKind; warning?: string };
export type CompactionChoice =
  | { style: FocusedCompactStyle; focus: string }
  | { style: "snapcompact" }
  | { style: "shake"; shake: ShakeKind };

/** Focus cannot leak into Snapcompact or Shake, even after changing styles. */
export function compactionChoice(style: CompactStyle, focus: string, shake: ShakeKind): CompactionChoice {
  if (style === "snapcompact") return { style };
  if (style === "shake") return { style, shake };
  return { style, focus: focus.trim() };
}

/** Auto uses typed RPC; only explicitly chosen styles use the slash transport. */
export function compactionCommand(choice: CompactionChoice): string | null {
  if (choice.style === "auto") return null;
  if (choice.style === "shake") return `/shake ${choice.shake}`;
  if (choice.style === "snapcompact") return "/compact snapcompact";
  return `/compact ${choice.style}${choice.focus ? ` ${choice.focus}` : ""}`;
}

/**
 * Styles only some omp versions or accounts have. Offered, and read as a style
 * rather than a focus, only when the session's own `/compact` lists them.
 */
const OPTIONAL_STYLES = ["smolscan", "spotlight"] as const;
export type OptionalCompactStyle = (typeof OPTIONAL_STYLES)[number];

export function optionalCompactStyles(commands: readonly CatalogueCommand[] | undefined): OptionalCompactStyle[] {
  const listed = findCatalogueCommand(commands, "compact")?.subcommands ?? [];
  return OPTIONAL_STYLES.filter((style) => listed.some((entry) => entry.name.toLowerCase() === style));
}

export function parseCompactionDraft(name: string, args: string, optional: readonly OptionalCompactStyle[] | "unknown" = []): CompactDraft | null {
  const keyword = (args.split(/\s/, 1)[0] ?? "").toLowerCase();
  if (name === "shake") {
    const shake = args.toLowerCase();
    if (shake === "images" || shake === "thinking" || shake === "elide" || shake === "") {
      return { style: "shake", shake: shake || "elide" };
    }
    return { style: "shake", warning: "Choose what to remove: elide, images or thinking." };
  }
  if (name !== "compact") return null;
  const focus = args.slice(keyword.length).trimStart();
  if (optional === "unknown") {
    if (OPTIONAL_STYLES.some((entry) => entry === keyword)) return { style: "auto", warning: "Commands are still loading. Try again in a moment." };
    optional = [];
  }
  if (keyword === "snapcompact") {
    return focus
      ? { style: "snapcompact", warning: "Snapcompact doesn’t accept focus instructions." }
      : { style: "snapcompact" };
  }
  const style = keyword === "remote" || keyword === "handoff" || keyword === "soft"
    ? keyword : optional.find((entry) => entry === keyword);
  if (style) return focus ? { style, focus } : { style };
  return args ? { style: "auto", focus: args } : { style: "auto" };
}

/** Bare compact opens the picker. A typed style or focus is a confirmed request. */
export type ComposerRoute =
  | { kind: "prompt" }
  | { kind: "command"; name: string }
  | { kind: "native"; name: string }
  | { kind: "compact-picker" }
  | { kind: "compact"; choice: CompactionChoice }
  | { kind: "invalid-compaction"; message: string }
  | { kind: "side-question"; question: string }
  | { kind: "invalid-side-question"; message: string }
  | { kind: "goal"; objective: string }
  | { kind: "goal-op"; op: GoalRouteOp }
  | { kind: "invalid-goal"; message: string }
  | { kind: "call" }
  | { kind: "invalid-call"; message: string }
  | { kind: "terminal-only"; message: string }
  | { kind: "shell"; command: string; excludeFromContext: boolean };

/** `/goal` words that act on the current goal instead of naming a new one. */
export type GoalRouteOp = "show" | "pause" | "resume" | "drop";

/** `/goal …` as omp reads it: one of its verbs, else the whole text is the objective. */
function goalRoute(args: string, commands: readonly CatalogueCommand[] | undefined): ComposerRoute {
  const verb = args.toLowerCase();
  if (verb === "show" || verb === "pause" || verb === "resume" || verb === "drop") return { kind: "goal-op", op: verb };
  const [, word, rest = ""] = /^(set|budget)(?:\s+([\s\S]*))?$/i.exec(args) ?? [];
  if (word?.toLowerCase() === "set") return { kind: "goal", objective: rest.trim() };
  if (word) {
    // The `goal` RPC has no budget op; only omp's own text command changes one.
    return findCatalogueCommand(commands, "goal")?.subcommands?.some((entry) => entry.name === "budget")
      ? { kind: "command", name: "goal" }
      : { kind: "invalid-goal", message: "This omp version can’t change a goal’s limit. Drop the goal and set a new one." };
  }
  return { kind: "goal", objective: args };
}

const bare = (name: string): string => name.replace(/^\/+/, "").toLowerCase();

/**
 * `/name args` -> `name` (lowercased). `:` also ends the name, as in omp's
 * parser. `/tmp/notes.md` is a path, not a command.
 */
export function slashCommandName(text: string): string | null {
  const match = /^\/([^\s:]+)/.exec(text.trimStart());
  const name = match?.[1];
  return name && !name.includes("/") ? name.toLowerCase() : null;
}

/** The catalogue entry a typed name or alias refers to. */
export function findCatalogueCommand<T extends CatalogueCommand>(
  commands: readonly T[] | undefined,
  name: string,
): T | undefined {
  const wanted = bare(name);
  // Templates expand only after command dispatch. A discovery merge must
  // never let a same-name template mask a command or its alias.
  const matches = (command: T) => bare(command.name) === wanted
    || (command.aliases ?? []).some(alias => bare(alias) === wanted);
  return commands?.find(command => command.source !== "prompt" && matches(command))
    ?? commands?.find(matches);
}

/**
 * omp 19.8.9 builtins that exist only in its terminal. omp never lists them to
 * Pulse and treats one sent as a message as ordinary text: `/pause` started a
 * turn instead of pausing. Those with a screen here are TUI_ONLY_COMMANDS
 * (app/commands/command-registry.ts), not in this list.
 */
const TERMINAL_ONLY = /^(?:branch|cleanse|collab|copy|debug|delete|exit|extended-context|extensions|git|hotkeys|hub|join|leave|local|login|logout|omfg|open|pause|plan-review|precise|providers|q|queue|quit|record|restart|rewind|schedule|secrets|setup|skillful|skills|slow|status|subagents|tan|temperature|top_k|vibe)$/;

/**
 * A draft whose leading shape takes it out of the normal conversation.
 * Appending an agent reference to one would change the operation, and `!`
 * would run the reference line in the shell, so the composer refuses the mix.
 */
export function leadsWithCommand(text: string): boolean {
  return /^[/!?]/.test(text.trimStart());
}

/** Flag a risky draft before the separate Send or Run action. */
export function voiceReviewReason(text: string, quality: TranscriptQuality): string | null {
  if (quality !== "final") return "The transcript may be incomplete. Check it before sending.";
  if (leadsWithCommand(text)) return "This looks like a command. Check it before continuing.";
  return null;
}

/**
 * Images always travel with a message: neither a shell command nor a printing
 * builtin can carry them, and silently dropping a photo is worse than sending
 * the text as prose. A draft carrying an agent reference is prose too: its
 * reference text comes from the transcript and must never reach the shell or
 * a command's arguments.
 */
export function routeComposerText(
  text: string,
  commands: readonly CatalogueCommand[] | undefined,
  hasImages = false,
  hasAgentReference = false,
): ComposerRoute {
  // Never turn a request for private advice into a message with attachments.
  if (hasImages && slashCommandName(text) === "next") {
    return { kind: "invalid-side-question", message: "Remove photos before asking /next. Nothing was sent." };
  }
  if (hasImages && slashCommandName(text) === "live") {
    return { kind: "invalid-call", message: "Remove photos before starting a call. Nothing was sent." };
  }
  if (hasImages || hasAgentReference) return { kind: "prompt" };
  const trimmed = text.trim();
  if (trimmed.startsWith("?")) return { kind: "side-question", question: trimmed.slice(1).trim() };
  if (trimmed.startsWith("!")) {
    const excludeFromContext = trimmed.startsWith("!!");
    const command = trimmed.slice(excludeFromContext ? 2 : 1).trim();
    // A lone `!` is not a command; there is nothing to run.
    return command ? { kind: "shell", command, excludeFromContext } : { kind: "prompt" };
  }
  const name = slashCommandName(trimmed);
  if (!name) return { kind: "prompt" };
  const args = trimmed.replace(/^\/[^\s:]+:?\s*/, "");
  if (name === "btw") return { kind: "side-question", question: args };
  if (name === "next") return { kind: "side-question", question: args ? `/next ${args}` : "/next" };
  if (name === "live") {
    return args ? { kind: "invalid-call", message: "/live starts a call and takes no message. Send /live by itself." } : { kind: "call" };
  }
  if (name === "goal") return goalRoute(args, commands);
  // The standalone handoff command prints asynchronously, rather than using
  // the completion-aware `/compact handoff` path.
  if (name === "handoff") return { kind: "command", name };
  if (name === "compact" && !args) return { kind: "compact-picker" };
  const compact = parseCompactionDraft(name, args,
    // Before the catalogue arrives the word may be a style or a focus.
    findCatalogueCommand(commands, "compact") ? optionalCompactStyles(commands) : "unknown");
  if (compact?.warning) return { kind: "invalid-compaction", message: compact.warning };
  if (compact) return { kind: "compact", choice: compactionChoice(compact.style, compact.focus ?? "", compact.shake ?? "elide") };
  const command = findCatalogueCommand(commands, name);
  if (command?.native) return { kind: "native", name: bare(command.name) };
  if (command?.source === "builtin") return { kind: "command", name: bare(command.name) };
  // A skill, template or extension may use the same name; the catalogue knows.
  if (!command && TERMINAL_ONLY.test(name)) {
    return { kind: "terminal-only", message: `/${name} only works in omp’s terminal. To send this as a message, start it with another word.` };
  }
  return { kind: "prompt" };
}
/** The same routing decision drives the pre-submit affordance and dispatch. */
export function composerAction(
  text: string,
  commands: readonly CatalogueCommand[] | undefined,
  hasImages = false,
  hasAgentReference = false,
): { label: "Run" | "Send" | "Ask"; description: string | null } {
  const route = routeComposerText(text, commands, hasImages, hasAgentReference);
  if (route.kind === "shell") {
    return {
      label: "Run",
      description: `${route.excludeFromContext ? "Output stays out of model context." : "Output enters model context."} OMP configured user shell · piped output (no terminal PTY).`,
    };
  }
  if (route.kind === "invalid-side-question") return { label: "Ask", description: route.message };
  if (route.kind === "side-question") {
    return { label: "Ask", description: "The answer stays out of this conversation." };
  }
  if (route.kind === "compact-picker") return { label: "Run", description: "Choose how to compact this conversation." };
  if (route.kind === "compact") return { label: "Run", description: null };
  if (route.kind === "invalid-compaction" || route.kind === "invalid-goal" || route.kind === "invalid-call" || route.kind === "terminal-only") return { label: "Run", description: route.message };
  if (route.kind === "call") return { label: "Run", description: "Start a voice call with omp." };
  const shellText = routeComposerText(text, commands).kind === "shell";
  return {
    label: "Send",
    description: shellText
      ? `Send as a prompt with ${hasImages && hasAgentReference ? "photos and agent references" : hasImages ? "photos" : "agent references"}. Nothing runs directly.`
      : null,
  };
}

/**
 * Where a plugin's `pulse.session.prompt` text is about to go: the conversation open
 * on screen (its composer's Send path, with the live catalogue) or one that is not
 * open (the durable send, where no catalogue is loaded).
 */
export type PluginPromptTarget =
  | { kind: "open"; commands: readonly CatalogueCommand[] | undefined }
  | { kind: "not-open" };

/**
 * Why a plugin's prompt is refused, or null when it may be sent. The one rule
 * for both send routes. A plugin sends messages: skills, prompt templates and
 * extension commands are messages too (omp expands them), but a shell command
 * (that is `session.bash`), a builtin (compaction is `session.rpc`), and
 * anything that opens a sheet or app screen on the person's phone (`/btw`,
 * `/goal`, `/plan`, native rows) are not. The text is judged trimmed, as the
 * composer judges it. Without a catalogue (`not-open`) a slash command cannot
 * be told from a builtin, so every one is refused.
 */
export function pluginPromptRefusal(text: string, target: PluginPromptTarget): string | null {
  const trimmed = text.trim();
  if (trimmed.startsWith("!")) return "Run commands with session.bash";
  if (target.kind === "not-open") {
    return trimmed.startsWith("/") ? "Open the conversation to run a slash command" : null;
  }
  if (/^\/plan(?:\s|$)/i.test(trimmed)) return PLUGIN_SCREEN_REFUSAL;
  const route = routeComposerText(trimmed, target.commands);
  switch (route.kind) {
    case "prompt":
      return null;
    case "command":
    case "compact-picker":
    case "compact":
    case "invalid-compaction":
    case "terminal-only":
      return "Plugins cannot run built-in commands; use session.rpc";
    case "native":
    case "call":
    case "invalid-call":
    case "side-question":
    case "invalid-side-question":
    case "goal":
    case "goal-op":
    case "invalid-goal":
      return PLUGIN_SCREEN_REFUSAL;
    case "shell":
      return "Run commands with session.bash";
  }
}

const PLUGIN_SCREEN_REFUSAL = "Plugins cannot run commands that open app screens";
