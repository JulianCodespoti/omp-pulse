import {
  Accessibility, Activity, Archive, BatteryCharging, Bell, Bike, Binary, Bird, Book, BookOpen, Bot, Box, Braces,
  Brain, BrushCleaning, Bug, Calculator, CalendarDays, Camera, Car, Cast, ChartNoAxesCombined, ClipboardList,
  Clock, Cloud, CloudRain, CloudUpload, CodeXml, Coffee, Columns3, Command, Compass, Container, Copy, Cpu,
  CreditCard, Database, Download, Droplets, Earth, Eye, FileArchive, FileSpreadsheet, FileText, Film, Fish,
  Flag, Flame, FlaskConical, Focus, FolderOpen, Gamepad2, Gauge, Gem, Gift, GitBranch, GitMerge, Globe,
  GraduationCap, Hammer, Hand, HardDrive, HeartPulse, House, Image, Inbox, KeyRound, Keyboard, LampDesk,
  Landmark, Languages, Laptop, Layers, LayoutGrid, Leaf, LifeBuoy, Lightbulb, Link, ListChecks, ListOrdered,
  ListTodo, ListTree, Lock, Logs, Mail, MapPin, Maximize2, MessageCircleQuestionMark, MessagesSquare, Mic,
  Microscope, Monitor, Moon, Mountain, MousePointer2, Music, Network, NotebookPen, Package, Palette,
  PanelsTopLeft, PawPrint, PenLine, PencilRuler, Pin, Plane, Play, Plug, Power, Printer, Radio, Receipt,
  RefreshCw, Reply, Rocket, RotateCcw, Route, Ruler, Save, Scale, ScanLine, Scissors, Search, Send, Server, Settings,
  Share2, Shield, Ship, ShoppingCart, Signature, SlidersHorizontal, Smartphone, SquareTerminal, Star, Sun,
  Tablet, Tags, Target, Tent, Terminal, Trees, Tv, Type, UserRound, UsersRound, Utensils, Volume2, Wallet,
  Watch, Wifi, Wind, Workflow, Wrench, Zap, type LucideIcon,
} from "lucide-react";
import type { OmpSessionSummary } from "../../domain/protocol";
import { projectLabel, sessionTitle } from "../session-format";
import type { SessionState } from "../session-status";
import type { difference } from "./control-room";

// The keys double as compact captions. Only these statically imported drawings ship,
// not the entire Lucide catalogue or a dynamic chunk per icon.
export const chatIcons = {
  Air: [Wind, "aircon hvac thermostat cooling heating vane acunit"],
  Tax: [Receipt, "tax taxes vat gst deductions"],
  Money: [Wallet, "money financial finance finances budget expenses savings spending salary"],
  Pay: [CreditCard, "checkout payment payments stripe billing invoice invoices card"],
  Bank: [Landmark, "bank banking mortgage loan"],
  Chat: [MessagesSquare, "chat chats conversation conversations messaging messenger"],
  Plan: [ClipboardList, "plan plans planning roadmap rollout milestone milestones"],
  Home: [House, "home house automation hass homeassistant smartthings"],
  RPC: [SquareTerminal, "rpc cli terminal console pty tty repl"],
  Desk: [Monitor, "desktop desktops graphical hyprland omarchy wm wayland"],
  Files: [CloudUpload, "file files upload uploads uploading attachment attachments"],
  Auth: [KeyRound, "authentication auth login signin sso oauth password passkey credentials"],
  Speed: [Gauge, "performance latency speed slow sluggish profiling throughput benchmarks benchmark"],
  Nav: [Compass, "navigation nav navbar drawer tabs tabbar routing sidebar"],
  Bell: [Bell, "notifications notification alerts alert push reminders reminder"],
  Print: [Printer, "printer printing print spooler"],
  Cal: [CalendarDays, "calendar calendars schedule scheduling agenda appointment meetings meeting"],
  Find: [Search, "search searching finding indexing index lookup finder"],
  Prefs: [Settings, "settings configuration config preferences prefs options"],
  Email: [Mail, "email emails mail outlook gmail smtp mailbox"],
  Box: [Inbox, "inbox triage unread"],
  Retry: [RotateCcw, "retry retries retrying rerun resend"],
  Sync: [RefreshCw, "sync syncing synchronisation synchronization reconciliation refresh"],
  App: [PanelsTopLeft, "launcher launchers widgets widget homescreen dashboard"],
  Page: [FileText, "report reports document documents docs documentation readme markdown pdf docx"],
  Setup: [Package, "installer install installation setup packaging dependencies dependency package packages npm"],
  Photo: [Image, "image images photo photos pictures gallery thumbnails screenshot screenshots"],
  Phone: [Smartphone, "phone mobile android ios apk capacitor handset iphone samsung"],
  Web: [Globe, "web website browser chrome chromium safari firefox http https domain dns"],
  Bug: [Bug, "bug bugs crash crashes regression regressions traceback debugging exception exceptions"],
  Test: [FlaskConical, "test tests testing spec specs assertions coverage playwright puppeteer suite e2e"],
  Data: [Database, "database databases db data sql postgres postgresql sqlite mysql migration migrations schema"],
  API: [Braces, "api apis endpoint endpoints rest graphql json yaml swagger"],
  Git: [GitBranch, "git github gitlab repository repositories repo repos worktree worktrees branch branches"],
  Merge: [GitMerge, "merge merges rebase pr prs conflict conflicts"],
  Ship: [Rocket, "deploy deployment deploys release releases publish shipping production"],
  Build: [Hammer, "build builds compilation compile compiler cargo gradle cmake msbuild bundler"],
  CI: [Workflow, "pipeline pipelines ci cicd actions workflow workflows jobs"],
  Cloud: [Cloud, "cloud azure aws gcp terraform bicep infra infrastructure"],
  Store: [HardDrive, "storage disk disks quota edquot filesystem drive space"],
  Cache: [Archive, "cache caching offline persisted persistence"],
  Copy: [Copy, "copy duplicate clone clipboard paste"],
  Save: [Save, "save saving autosave saved"],
  Get: [Download, "download downloads downloading export exports"],
  Open: [FolderOpen, "folder folders directory directories project projects workspace workspaces paths"],
  Zip: [FileArchive, "zip tar gzip compression compress archive archives"],
  Lock: [Lock, "security permissions permission encryption certificates certificate tls privacy secrets vault"],
  Shield: [Shield, "roles access acl role protection policy policies guardrails compliance"],
  User: [UserRound, "user users account accounts profile profiles identity identities avatar"],
  Team: [UsersRound, "team teams staff people group groups collaboration"],
  Link: [Link, "link links linking pairing pair deeplink url urls"],
  WiFi: [Wifi, "wifi wireless wlan hotspot"],
  Net: [Network, "connection connections network networking internet proxy vpn reconnect reconnecting lan"],
  Live: [Radio, "streaming stream streams realtime websocket websockets socket sockets ws live"],
  Bot: [Bot, "agent agents subagent subagents bot bots chatbot"],
  AI: [Brain, "ai llm llms model models gpt claude gemini codex reasoning prompts prompt"],
  Notes: [NotebookPen, "notes note knowledge memory memories recall notebook journal"],
  Write: [PenLine, "editor editing writing compose composer typing draft drafts text rename renaming"],
  Keys: [Keyboard, "keyboard keyboards keybinding keybindings shortcuts hotkey hotkeys ime"],
  UI: [LayoutGrid, "ui layout design redesign styling css styles visual ux interface component components"],
  Art: [Palette, "colours colors theme themes colour color appearance palette contrast dark light wallpaper"],
  Type: [Type, "typography fonts font typeface lettering"],
  View: [Eye, "view views preview previews visibility display displays monitor monitors screen screens"],
  Zoom: [Maximize2, "zoom fullscreen enlarge resizing resize scaling scale"],
  Touch: [Hand, "touch gestures gesture swipe swiping drag scrolling scroll pointer"],
  Tap: [MousePointer2, "tap click clicking buttons button mouse cursor input"],
  Play: [Play, "playback play player animation animations motion transition transitions"],
  Film: [Film, "film movie movies video videos youtube recording capture mp4"],
  Sound: [Volume2, "sound audio volume speaker speakers music noise"],
  Voice: [Mic, "microphone mic voice speech whisper dictation transcription"],
  Cam: [Camera, "camera cameras photography webcam"],
  Time: [Clock, "clock timer timers timeout timeouts timezone timestamps time dates"],
  Track: [ChartNoAxesCombined, "tracking metrics analytics telemetry charts chart graphs graph statistics trends"],
  Logs: [Logs, "log logs logging diagnostics trace traces tracing"],
  RAM: [Cpu, "cpu gpu hardware processor ram vram chipset"],
  Power: [BatteryCharging, "power battery charging sleep suspend idle"],
  Run: [Activity, "running activity health status heartbeat availability"],
  Host: [Server, "server servers host hosts daemon runtime backend service services systemd"],
  Shell: [Terminal, "shell bash powershell zsh sh scripts script scripting commands command"],
  Code: [CodeXml, "code coding implementation refactor refactoring syntax lint linting"],
  Tree: [ListTree, "tree hierarchy nested categories structure"],
  List: [ListTodo, "list lists tasks task todo todos backlog checklist"],
  Check: [ListChecks, "validation verification checks qa quality audit verify"],
  Review: [BookOpen, "review reviews reading tutorial guide guides manual lessons"],
  Ask: [MessageCircleQuestionMark, "question questions ask approval approvals feedback"],
  Reply: [Reply, "reply replies response responses followup"],
  Send: [Send, "send sending delivery messages message"],
  Board: [Columns3, "board boards kanban tickets ticket issue issues ado jira"],
  Paper: [FileSpreadsheet, "excel xlsx csv spreadsheet spreadsheets workbook sheets table tables"],
  Shop: [ShoppingCart, "cart shop shopping store product products orders order"],
  Food: [Utensils, "food dinner cooking recipes meal meals restaurant"],
  Place: [MapPin, "address location locations map maps gps places"],
  Trip: [Plane, "travel flights flight plane airport trip holiday"],
  Car: [Car, "car vehicle driving transport parking"],
  Rain: [CloudRain, "weather rain forecast radar"],
  Sun: [Sun, "sun brightness daylight sunrise sunset"],
  Bulb: [Lightbulb, "lamp lights lighting bulb bulbs ideas idea"],
  TV: [Tv, "television tv"],
  Water: [Droplets, "water purifier pump humidity garden"],
  Fit: [HeartPulse, "fitness heart workout exercise healthcheck medical training"],
  Game: [Gamepad2, "game games gaming controller"],
  Safe: [LifeBuoy, "recovery recover rescue backup backups restore rollback"],
  Tune: [SlidersHorizontal, "tuning calibration adjust controls control"],
  Clean: [BrushCleaning, "clean cleanup cleaning remove delete deletion purge"],
  Path: [Route, "route routes redirects redirect"],
  Tags: [Tags, "tag tags labels label metadata"],
  Text: [Languages, "language languages translation translations localisation localization locale i18n"],
  A11y: [Accessibility, "accessibility accessible a11y screenreader"],
  Stack: [Layers, "layers modal sheet overlay dropdown menu menus"],
  Pin: [Pin, "pinned pin pins pinning"],
  Scan: [ScanLine, "scan scanner barcode qr scanning"],
  Patch: [Wrench, "patch patches repair repairs"],
  Plug: [Plug, "plugin plugins extension extensions integration integrations addons"],
  Queue: [ListOrdered, "queue queues ordering priority sort sorting reorder"],
  Boot: [Power, "startup launch boot initialisation initialization"],
  Pods: [Container, "docker containers container kubernetes k8s pod pods composefile"],
  PC: [Laptop, "laptop pc computer computers machine machines windows macos linux"],
  Watch: [Watch, "watch watches wearable wearables"],
  Tab: [Tablet, "tablet tablets ipad"],
  Cast: [Cast, "cast casting mirroring chromecast"],
  Share: [Share2, "share sharing shares"],
  Sign: [Signature, "signing signature signed"],
  Math: [Calculator, "calculator maths math calculation calculations"],
  Learn: [GraduationCap, "learn learning education school course courses study"],
  Lab: [Microscope, "research experiments experiment prototype prototypes analysis"],
  Goal: [Target, "goal goals objectives objective target targets"],
  Scale: [Scale, "legal law contract contracts terms licence license"],
  Star: [Star, "favourite favourites favorite favorites stars star"],
  Book: [Book, "book books library libraries"],
  Gift: [Gift, "gift gifts birthdays birthday"],
  Flag: [Flag, "flags flag feature features"],
  Fire: [Flame, "fire fireplace urgent"],
  Leaf: [Leaf, "energy sustainability solar climate"],
  Craft: [Scissors, "cut cuts clips trimming"],
  Size: [Ruler, "dimensions measurements measure measuring sizing size"],
  Draw: [PencilRuler, "drawing canvas illustration sketch vector svg"],
  Bits: [Binary, "binary bytes encoding decoding hex"],
  Music: [Music, "song songs tracks midi piano"],
  Focus: [Focus, "focus blur"],
  Lamp: [LampDesk, "lamps deskwork"],
  Globe: [Earth, "world countries region global"],
  Cube: [Box, "cube 3d cad render rendering geometry stl"],
  Gem: [Gem, "gem ruby gems"],
  Bolt: [Zap, "bolt lightning fastmode"],
  Moon: [Moon, "night bedtime moon"],
  Boat: [Ship, "boat boats sailing yacht"],
  Woods: [Trees, "trees forest outdoor outdoors"],
  Peak: [Mountain, "mountain hiking peaks"],
  Bike: [Bike, "biking bicycle bike cycling"],
  Bird: [Bird, "bird birds"],
  Paw: [PawPrint, "pet pets cat cats dog dogs"],
  Fish: [Fish, "fish fishing"],
  Tent: [Tent, "camping tent"],
  Mac: [Command, "keychain mac apple ipados"],
  Coffee: [Coffee, "coffee cafe"],
} as const satisfies Record<string, readonly [LucideIcon, string]>;

export type IconName = keyof typeof chatIcons;
export type IconChoice = { name: IconName; custom?: IconName; pending?: true };
export type IconBook = Record<string, IconChoice>;
const iconNames = Object.keys(chatIcons) as IconName[];
const keywords = new Map<string, IconName>();
for (const name of iconNames) {
  for (const word of chatIcons[name][1].split(" ")) keywords.set(word, name);
}

// omp sometimes prefixes a desktop title with a Nerd Font glyph. Interpret
// known hints before sessionTitle removes them; never render arbitrary markup.
const terminalHints = new Map<string, IconName>([
  ["\uf120", "RPC"], ["\uf188", "Bug"], ["\uf121", "Code"], ["\uf1c0", "Data"], ["\uf0c2", "Cloud"],
  ["\uf023", "Lock"], ["\uf013", "Prefs"], ["\uf015", "Home"], ["\uf0e0", "Email"], ["\uf133", "Cal"],
]);
const phrases = new Map<string, IconName>([
  ["air con", "Air"], ["air conditioning", "Air"], ["home screen", "Home"], ["home assistant", "Home"],
  ["sign in", "Auth"], ["log in", "Auth"], ["pull request", "Merge"], ["dark mode", "Art"],
]);
const general = new Set<IconName>(["Speed", "Check", "Code", "Build", "UI", "App", "Patch", "Run", "Open", "Photo", "Tune", "Clean"]);
const filler = new Set("a an and add new the to for of on in fix make update improve set up implement change debug with untitled session".split(" "));
const tokens = (text: string) => text.slice(0, 180).match(/[\p{L}\p{N}]+/gu) ?? [];

export function findIcons(query: string): readonly IconName[] {
  const search = query.trim().toLowerCase();
  if (!search) return iconNames;
  const phrase = phrases.get(search);
  return iconNames.filter(name => name === phrase || name.toLowerCase().includes(search) || chatIcons[name][1].includes(search));
}

// Specific nouns like “uploads” beat “speed” in “Speed up image uploads”.
// Keep secondary matches so two chat tools can use a keyboard and a bell.
function topics(words: string[]): IconName[] {
  const specific: IconName[] = [], secondary: IconName[] = [];
  const lower = words.map(word => word.toLowerCase());
  for (const [index, word] of lower.entries()) {
    const name = phrases.get(`${word} ${lower[index + 1]}`) ?? keywords.get(word);
    if (name) (general.has(name) ? secondary : specific).push(name);
  }
  return specific.concat(secondary);
}

/** Labels stay local to the rendered title. The shared preferences never hold chat text. */
export function chatLabel(title: string, icon?: IconName): string {
  if (title === "New chat") return "New";
  const words = tokens(title);
  const matches = topics(words);
  if (icon && matches.includes(icon)) return icon;
  if (matches.length) return matches[0];
  const word = words.find(part => !filler.has(part.toLowerCase()));
  if (!word) return "New";
  const suffix = words.at(-1);
  const prefix = Array.from(word);
  // Keep the distinguishing part of titles like “Worker 4” and “PRJ-612”.
  if (suffix && suffix !== word && /^\d{1,4}$/.test(suffix)) return prefix.slice(0, 5 - suffix.length).join("") + suffix;
  return prefix.slice(0, 5).join("");
}

// More neutral silhouettes than slots, so even twelve chats without titles
// can never exhaust the pool. The starting point belongs to the chat.
const neutral: readonly IconName[] = ["Cube", "Gem", "Bolt", "Moon", "Boat", "Woods", "Peak", "Bike", "Bird", "Paw", "Fish", "Tent", "Coffee", "Star", "Flag", "Leaf"];
function fallbackIcon(id: string, taken: Set<IconName>): IconName {
  const start = parseInt(id, 36) % neutral.length || 0;
  for (let i = 0; i < neutral.length; i++) {
    const name = neutral[(start + i) % neutral.length];
    if (!taken.has(name)) return name;
  }
  throw new Error("More visible chats than fallback icons");
}

interface Chat { id: string; row: OmpSessionSummary }
function provisional(row: OmpSessionSummary) {
  const title = row.title?.trim();
  return !title || title === "Untitled session" || title === "New chat" || title === projectLabel(row);
}

function suggest({ row }: Chat, taken: ReadonlySet<IconName>, stored?: IconChoice): IconChoice | undefined {
  if (stored && !stored.pending) return stored;
  const project = row.cwd ? projectLabel(row) : "";
  const pending = provisional(row);
  if (pending && stored) return stored;
  const hint = terminalHints.get(row.title?.trim()[0] ?? "");
  const names = pending ? [] : topics(tokens(sessionTitle(row)));
  if (hint) names.unshift(hint);
  const name = (names.length ? names : topics(tokens(project))).find(candidate => !taken.has(candidate));
  if (name) return pending ? { name, pending: true } : { name };
}

/** Allocate only the visible slots. Existing occupants have first refusal,
 * then returning chats, then new titles. A fallback never steals a match. */
export function assignIcons<T extends Chat>(items: (T | null)[], book: IconBook, slots: readonly (string | null)[]) {
  const taken = new Set<IconName>();
  const assigned = new Map<T, IconChoice>();
  const rank = ({ id, row }: T) => {
    const saved = book[id];
    if (!saved || (saved.pending && !provisional(row))) return 3;
    if (!slots.includes(id)) return 2;
    return saved.custom && saved.custom !== saved.name ? 1 : 0;
  };
  const ordered = items.filter((item): item is T => item !== null).sort((a, b) => rank(a) - rank(b));
  for (const item of ordered) {
    const choice = suggest(item, taken, book[item.id]);
    if (!choice) continue;
    const name = choice.custom && !taken.has(choice.custom) ? choice.custom : choice.name;
    if (taken.has(name)) continue;
    taken.add(name);
    assigned.set(item, name === choice.name ? choice : { name, custom: choice.custom });
  }
  return items.map(item => {
    if (!item) return null;
    let icon = assigned.get(item);
    if (!icon) {
      icon = { name: fallbackIcon(item.id, taken) };
      const custom = book[item.id]?.custom;
      if (custom) icon.custom = custom;
      else if (provisional(item.row)) icon.pending = true;
      taken.add(icon.name);
    }
    return { ...item, icon };
  });
}

/** Drawer rows have full titles, so they can share the same icon. */
export function drawerIcon(chat: Chat) {
  const taken = new Set<IconName>();
  return suggest(chat, taken)?.name ?? fallbackIcon(chat.id, taken);
}

const limit = 256;
const known = (value: unknown): value is IconName => typeof value === "string" && Object.hasOwn(chatIcons, value);
export function parseIcons(value: unknown): IconBook {
  const book: IconBook = {};
  if (!value || typeof value !== "object") return book;
  for (const [id, entry] of Object.entries(value).slice(-limit)) {
    if (!/^[a-z0-9]{1,7}$/.test(id) || !entry || !known(entry.name)) continue;
    const choice: IconChoice = { name: entry.name };
    if (known(entry.custom)) choice.custom = entry.custom;
    else if (entry.pending === true) choice.pending = true;
    book[id] = choice;
  }
  return book;
}

/** Retain preferences, not session paths. Keep the book bounded even if this
 * phone switches between hundreds of different chats on paired computers. */
export function rememberIcons(book: IconBook, items: readonly ({ id: string; icon: IconChoice } | null)[]): IconBook {
  const current = new Map<string, IconChoice>();
  for (const item of items) if (item) current.set(item.id, item.icon);
  if (Array.from(current).every(([id, choice]) => {
    const old = book[id];
    return old?.name === choice.name && old.custom === choice.custom && old.pending === choice.pending;
  })) return book;
  const rest = Object.entries(book).filter(([id]) => !current.has(id));
  if (rest.length + current.size > limit) rest.sort(([, a], [, b]) => Number(!!a.custom) - Number(!!b.custom));
  return Object.fromEntries([...rest, ...current].slice(-limit));
}

/** A green tick means this turn finished, not just that it stopped streaming. */
export function chatBadge(row: OmpSessionSummary, state: SessionState, change: ReturnType<typeof difference>) {
  if (change === "stale") return null;
  if (state === "needs-you") return "ask";
  if (state === "working") return "working";
  if (change === "stopped") return "stopped";
  if (row.lastTurnOutcome === "completed" && row.snippet?.role !== "user") return "done";
  return state === "unread" ? "unread" : null;
}
export type ChatBadge = ReturnType<typeof chatBadge>;
