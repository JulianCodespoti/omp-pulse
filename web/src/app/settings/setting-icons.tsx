import {
  AudioLinesIcon,
  BellIcon,
  BookmarkIcon,
  BookOpenIcon,
  BotIcon,
  BrainIcon,
  ChartColumnIcon,
  CircleDollarSignIcon,
  CloudIcon,
  CodeXmlIcon,
  DatabaseIcon,
  FileTextIcon,
  FootprintsIcon,
  GaugeIcon,
  GitBranchIcon,
  GlobeIcon,
  GraduationCapIcon,
  ImageIcon,
  KeyboardIcon,
  LayersIcon,
  ListTodoIcon,
  MapIcon,
  MessageSquareIcon,
  MicIcon,
  Minimize2Icon,
  MonitorIcon,
  MoonIcon,
  MousePointer2Icon,
  PaletteIcon,
  PanelBottomIcon,
  PencilIcon,
  PlugIcon,
  PuzzleIcon,
  RepeatIcon,
  RocketIcon,
  ScaleIcon,
  SearchIcon,
  Share2Icon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareTerminalIcon,
  TimerIcon,
  TypeIcon,
  Volume2Icon,
  WindIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import type { JSX } from "react";

import { ProviderLogo } from "../ui/ProviderLogo";

// omp lists some 550 settings and adds more with every release, so an icon
// comes from the words in the key rather than from a table of keys.
const PROVIDERS: readonly (readonly [RegExp, string])[] = [
  [/openai|codex/i, "openai"],
  [/anthropic|claude/i, "anthropic"],
  [/google|gemini/i, "google"],
  [/openrouter/i, "openrouter"],
  [/ollama/i, "ollama"],
  [/kimi/i, "moonshot"],
];

// The first match wins: what a setting is about before the part of omp it belongs to.
const ICONS: readonly (readonly [RegExp, LucideIcon])[] = [
  [/cost$/i, CircleDollarSignIcon],
  // Before the speech rule: `ttsr` is omp's rules, `tts` its voice.
  [/^ttsr/, ScaleIcon],
  [/notif/i, BellIcon],
  [/sleep/i, MoonIcon],
  [/thinking|effort|reasoning/i, BrainIcon],
  [/timeout|delay|interval|ttl|idle/i, TimerIcon],
  [/approval|secur|secret|redact|restricted/i, ShieldCheckIcon],
  [/image|screenshot/i, ImageIcon],
  [/compact/i, Minimize2Icon],
  [/^advisor/, GraduationCapIcon],
  [/prewalk/i, FootprintsIcon],
  [/^retry|loop/i, RepeatIcon],
  [/cache/i, DatabaseIcon],
  [/tier/i, GaugeIcon],
  [/usage|telemetry/i, ChartColumnIcon],
  [/^stt|inputDevice/, MicIcon],
  [/voice|speech|^tts\.|outputDevice/i, Volume2Icon],
  [/^live/, AudioLinesIcon],
  [/^edit/, PencilIcon],
  [/^read/, FileTextIcon],
  [/^lsp/, CodeXmlIcon],
  [/^git|worktree|isolation|branch|checkpoint/i, GitBranchIcon],
  [/^(grep|glob|find|ast|exa)|search|searxng/i, SearchIcon],
  [/^(browser|fetch)|web/i, GlobeIcon],
  [/^mcp/, PlugIcon],
  [/^skill/, BookOpenIcon],
  [/extension|marketplace/i, PuzzleIcon],
  [/todo/i, ListTodoIcon],
  [/^(plan|goal)/, MapIcon],
  [/^(collab|share|stream)\./, Share2Icon],
  [/^(startup|update)/, RocketIcon],
  [/^(temperature|top[PK]|minP|presencePenalty|repetitionPenalty)$/, SlidersHorizontalIcon],
  [/^computer/, MonitorIcon],
  [/mouse|cursor/i, MousePointer2Icon],
  [/motion|shimmer|spinner|maxFps|smooth/i, WindIcon],
  [/model/i, SparklesIcon],
  [/^theme|color/i, PaletteIcon],
  [/^statusLine/, PanelBottomIcon],
  [/^title|symbol|markdown/i, TypeIcon],
  [/^(composer|input|paste|spelling)|autocomplete|keyword|vim/i, KeyboardIcon],
];

const TAB_ICON: Record<string, LucideIcon> = {
  model: SparklesIcon,
  interaction: MessageSquareIcon,
  context: LayersIcon,
  memory: BookmarkIcon,
  files: FileTextIcon,
  shell: SquareTerminalIcon,
  tools: WrenchIcon,
  tasks: BotIcon,
  providers: CloudIcon,
  appearance: MonitorIcon,
};

/** The icon of one omp setting; `tab` is the section it is listed in, for a key that says nothing. */
export function settingIcon(key: string, tab: string): JSX.Element {
  const provider = PROVIDERS.find(([pattern]) => pattern.test(key));
  if (provider) return <ProviderLogo provider={provider[1]} className="size-[22px]" />;
  const Icon = ICONS.find(([pattern]) => pattern.test(key))?.[1] ?? TAB_ICON[tab] ?? WrenchIcon;
  return <Icon />;
}
