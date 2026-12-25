import {
  ActivityIcon,
  BookOpenIcon,
  BotIcon,
  BrainIcon,
  BugIcon,
  ChartNoAxesColumnIcon,
  ChartPieIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  EraserIcon,
  FileTextIcon,
  FolderGit2Icon,
  FolderOutputIcon,
  ForwardIcon,
  GitBranchIcon,
  GitForkIcon,
  GlassesIcon,
  GlobeIcon,
  HistoryIcon,
  HourglassIcon,
  InfoIcon,
  KeyRoundIcon,
  LightbulbIcon,
  ListChecksIcon,
  ListIcon,
  ListTodoIcon,
  ListTreeIcon,
  LogOutIcon,
  MessageCircleQuestionMarkIcon,
  Minimize2Icon,
  PauseIcon,
  PencilIcon,
  PhoneIcon,
  PinIcon,
  PlayIcon,
  PlugIcon,
  PlusIcon,
  PuzzleIcon,
  RefreshCwIcon,
  RepeatIcon,
  RotateCwIcon,
  ScanSearchIcon,
  ScissorsIcon,
  ScrollTextIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  Share2Icon,
  ShieldCheckIcon,
  SparklesIcon,
  SquareSlashIcon,
  TargetIcon,
  ToggleLeftIcon,
  ToggleRightIcon,
  Trash2Icon,
  WrenchIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";

import { Row } from "../ui/Row";

/** omp's own commands, each with the picture its action has elsewhere in the app. */
const COMMAND_ICON: Record<string, LucideIcon> = {
  advisor: GlassesIcon,
  agents: BotIcon,
  branch: GitBranchIcon,
  browser: GlobeIcon,
  btw: MessageCircleQuestionMarkIcon,
  changelog: ScrollTextIcon,
  clear: EraserIcon,
  compact: Minimize2Icon,
  context: ChartPieIcon,
  copy: CopyIcon,
  debug: BugIcon,
  drop: Trash2Icon,
  dump: CopyIcon,
  export: DownloadIcon,
  extensions: PuzzleIcon,
  fast: ZapIcon,
  fork: GitForkIcon,
  goal: TargetIcon,
  handoff: ForwardIcon,
  jobs: ActivityIcon,
  live: PhoneIcon,
  login: KeyRoundIcon,
  logout: LogOutIcon,
  loop: RepeatIcon,
  marketplace: PuzzleIcon,
  mcp: PlugIcon,
  memory: BrainIcon,
  model: SparklesIcon,
  models: SparklesIcon,
  move: FolderOutputIcon,
  new: PlusIcon,
  next: LightbulbIcon,
  pin: PinIcon,
  plan: ListChecksIcon,
  plugins: PuzzleIcon,
  "reload-plugins": RefreshCwIcon,
  rename: PencilIcon,
  resume: HistoryIcon,
  retry: RotateCwIcon,
  review: ScanSearchIcon,
  security: ShieldCheckIcon,
  session: InfoIcon,
  settings: SettingsIcon,
  shake: ScissorsIcon,
  share: Share2Icon,
  slow: HourglassIcon,
  ssh: ServerIcon,
  stats: ChartNoAxesColumnIcon,
  status: InfoIcon,
  switch: SparklesIcon,
  thinking: BrainIcon,
  todo: ListTodoIcon,
  tools: WrenchIcon,
  tree: ListTreeIcon,
  usage: ChartNoAxesColumnIcon,
  wt: FolderGit2Icon,
};

/** What a subcommand does to its command's subject. */
const SUBCOMMAND_ICON: Record<string, LucideIcon> = {
  add: PlusIcon,
  clear: EraserIcon,
  copy: CopyIcon,
  create: PlusIcon,
  delete: Trash2Icon,
  disable: ToggleLeftIcon,
  done: CheckIcon,
  drop: Trash2Icon,
  dump: CopyIcon,
  edit: PencilIcon,
  enable: ToggleRightIcon,
  export: DownloadIcon,
  info: InfoIcon,
  install: DownloadIcon,
  list: ListIcon,
  off: ToggleLeftIcon,
  on: ToggleRightIcon,
  pause: PauseIcon,
  reconnect: RefreshCwIcon,
  refresh: RefreshCwIcon,
  reload: RefreshCwIcon,
  remove: Trash2Icon,
  resume: PlayIcon,
  rm: Trash2Icon,
  run: PlayIcon,
  search: SearchIcon,
  set: PencilIcon,
  show: InfoIcon,
  start: PlayIcon,
  status: InfoIcon,
  uninstall: Trash2Icon,
  update: RefreshCwIcon,
  view: InfoIcon,
};

/** A command from a skill, a file or a server shows where it comes from: its name is its author's. */
function sourceIcon(source: string): LucideIcon {
  if (source === "tasks") return ListTodoIcon;
  if (source.includes("skill")) return BookOpenIcon;
  if (source.includes("file") || source === "prompt") return FileTextIcon;
  if (source.includes("mcp")) return PlugIcon;
  return SquareSlashIcon;
}

/** The picture of a command, or of one of its subcommands. */
export function commandIcon(name: string, source = "builtin", subcommand = ""): LucideIcon {
  const sub = subcommand.toLowerCase();
  if (Object.hasOwn(SUBCOMMAND_ICON, sub)) return SUBCOMMAND_ICON[sub];
  const from = source.toLowerCase();
  const command = name.replace(/^\/+/, "").toLowerCase();
  return from === "builtin" && Object.hasOwn(COMMAND_ICON, command) ? COMMAND_ICON[command] : sourceIcon(from);
}

/**
 * A command's help as a short human phrase for a list row. omp writes
 * its descriptions for the terminal: a trailing period, a trailing
 * parenthetical about arguments ("Rename the current session (omit title to
 * generate)", "Manage SSH hosts (add, list, remove)") and the odd `<arg>`,
 * `[arg]` or `--flag`. The list shows what the command does; argument syntax
 * belongs to the input sheet that asks for it.
 */
export function displayDescription(text?: string): string | undefined {
  if (!text) return undefined;
  const phrase = text
    .trim()
    .replace(/\s+(?:<[^>]*>|\[[^\]]*\]|--[\w-]+)/g, "")
    .replace(/\s*\([^()]*\)\s*\.?$/, "")
    .replace(/[.:;,\s]+$/, "")
    .trim();
  return phrase || undefined;
}

/**
 * One slash command as a row of the palette: its picture (the inline slash
 * menu draws the same one), its name, what it does, and a live value (the
 * current model, context used) where a row's value goes.
 */
export function CommandRow({
  Icon, title, aliases, description, detail, drill = false, selected, framed = false, onClick,
}: {
  Icon: LucideIcon;
  title: string;
  aliases?: string;
  description?: string;
  detail?: string;
  /** It opens its subcommands instead of running. */
  drill?: boolean;
  selected?: boolean;
  /** In a sheet of commands the name is code: it is what you would type. */
  framed?: boolean;
  onClick: () => void;
}) {
  return (
    <Row
      testId="command-row"
      aria-label={[title, aliases, description, detail].filter(Boolean).join(". ")}
      selected={selected}
      onClick={onClick}
      chevron={drill}
      leading={<Icon aria-hidden />}
      title={
        <>
          <span data-testid="command-name" className={framed ? "font-mono text-code" : undefined}>{title}</span>
          {aliases ? <span data-testid="command-aliases" className="ml-2 text-meta text-tertiary">{aliases}</span> : null}
        </>
      }
      subtitle={description ? <span data-testid="command-description">{description}</span> : undefined}
      trailing={detail ? <span data-testid="command-detail">{detail}</span> : undefined}
    />
  );
}
