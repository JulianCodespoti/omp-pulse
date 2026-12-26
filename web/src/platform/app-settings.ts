/**
 * The settings that are kept on this device, for Director to look up and change when it is asked to
 * (src/server/http/director/settings.rs). The daemon asks the app that is on screen, and it answers with all of them:
 * what each is called and may be stays here, beside the pages that show them.
 */
import {
  ACCENTS,
  BACKGROUNDS,
  CODE_SIZES,
  CONTRASTS,
  CORNERS,
  DEFAULT_APPEARANCE,
  DENSITIES,
  ENTER_KEY,
  FONTS,
  LINE_SPACING,
  LONG_REPLIES,
  MESSAGE_STYLES,
  MOTION,
  SESSION_TIME,
  STREAMING,
  TEXT_SIZES,
  THINKING,
  USER_BUBBLES,
  getAppearance,
  setAppearance,
  type Appearance,
} from "./appearance";
import {
  hasNativeNotificationControls,
  readNativeNotificationPrefs,
  writeNativeNotificationPrefs,
  type NativeNotificationPrefs,
} from "./native-notifications";
import { PERFORMANCE_MODES, getPerformance, setPerformanceMode } from "./performance";

export interface AppSetting {
  key: string;
  label: string;
  place: string;
  about: string;
  value: string | number | boolean;
  kind: "boolean" | "number" | "enum" | "string";
  choices: readonly string[];
  min?: number;
  max?: number;
}

type Choices = readonly { readonly value: string }[];

/** Each with the name and the choices that Settings › Appearance shows. A switch has none. */
const LOOKS: Record<keyof Appearance, readonly [label: string, choices?: Choices]> = {
  textSize: ["Text size", TEXT_SIZES],
  density: ["Density", DENSITIES],
  accent: ["Accent colour", ACCENTS],
  accentHue: ["Accent hue, for the custom accent"],
  background: ["Background", BACKGROUNDS],
  contrast: ["Contrast", CONTRASTS],
  corners: ["Corners", CORNERS],
  font: ["Font", FONTS],
  lineSpacing: ["Line spacing", LINE_SPACING],
  userBubble: ["Your messages", USER_BUBBLES],
  streaming: ["Streaming", STREAMING],
  foldWork: ["Fold work"],
  thinking: ["Thinking", THINKING],
  longReplies: ["Long replies", LONG_REPLIES],
  wrapCode: ["Wrap code and diffs"],
  colourMarkdown: ["Coloured markdown"],
  motion: ["Reduce motion", MOTION],
  haptics: ["Haptics"],
  enterKey: ["Enter key", ENTER_KEY],
  sessionTime: ["Last active", SESSION_TIME],
  sessionLine: ["Status line under a chat"],
  codeSize: ["Code size", CODE_SIZES],
  messageStyle: ["Message style", MESSAGE_STYLES],
};

const NOTIFICATIONS: Partial<Record<keyof NativeNotificationPrefs, string>> = {
  enabled: "Notifications",
  agentEnd: "Notify when an agent finishes",
  needsInput: "Notify when an agent needs you",
  alerts: "Notify when something goes wrong",
  quietEnabled: "Quiet hours",
  quietStart: "Quiet hours from",
  quietEnd: "Quiet hours until",
};
const TIMES: ReadonlySet<string> = new Set(["quietStart", "quietEnd"]);

const NOTIFY = "app.notify.";
const PERFORMANCE = "app.performance";

const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

function minutesOf(value: unknown): number {
  const [, hours, minutes] = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim()) ?? [];
  const at = Number(hours) * 60 + Number(minutes);
  if (hours === undefined || Number(hours) > 23 || Number(minutes) > 59) throw new Error("Give a time of day, such as 22:30.");
  return at;
}

export async function appSettings(): Promise<AppSetting[]> {
  const appearance = getAppearance();
  const looks = Object.entries(LOOKS).map(([name, [label, choices]]): AppSetting => ({
    key: `app.${name}`,
    label,
    place: "Settings › Appearance",
    about: "How the app looks on this device.",
    value: appearance[name as keyof Appearance],
    kind: choices ? "enum" : typeof appearance[name as keyof Appearance] === "number" ? "number" : "boolean",
    choices: choices?.map((choice) => choice.value) ?? [],
    ...(name === "accentHue" ? { min: 0, max: 359 } : {}),
  }));
  const performance: AppSetting = {
    key: PERFORMANCE,
    label: "Performance",
    place: "Settings › Performance",
    about: "How much data and memory the app spends to feel quicker.",
    value: getPerformance().mode,
    kind: "enum",
    choices: PERFORMANCE_MODES.map((mode) => mode.value),
  };
  // The app keeps these. A browser only has what it allows a page.
  const prefs = hasNativeNotificationControls() ? await readNativeNotificationPrefs().catch(() => null) : null;
  const notifications = prefs === null ? [] : Object.entries(NOTIFICATIONS).map(([name, label]): AppSetting => {
    const value = prefs[name as keyof NativeNotificationPrefs];
    return {
      key: `${NOTIFY}${name}`,
      label,
      place: "Settings › Notifications",
      about: "What this phone rings for.",
      value: TIMES.has(name) ? clock(Number(value)) : value,
      kind: TIMES.has(name) ? "string" : "boolean",
      choices: [],
    };
  });
  return [...looks, performance, ...notifications];
}

/** `value` has been checked against what the setting takes. Null is what it has by default. */
async function set(key: string, value: string | number | boolean | null): Promise<void> {
  if (key.startsWith(NOTIFY)) {
    const name = key.slice(NOTIFY.length);
    if (value === null) throw new Error("Say on or off.");
    await writeNativeNotificationPrefs({ [name]: TIMES.has(name) ? minutesOf(value) : value });
  } else if (key === PERFORMANCE) {
    setPerformanceMode(PERFORMANCE_MODES.find((mode) => mode.value === value)?.value ?? "auto");
  } else {
    const name = key.slice("app.".length) as keyof Appearance;
    if (!(name in LOOKS)) throw new Error(`The app has no setting "${name}".`);
    setAppearance({ [name]: value ?? DEFAULT_APPEARANCE[name] });
  }
}

/** The answer to an `app_settings` frame, or null where nobody is looking: another device may have the app open too. */
export async function answerAppSettings(asked: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  if (typeof asked.id !== "number" || document.visibilityState !== "visible") return null;
  const change = asked.set as { key?: unknown; value?: unknown } | null | undefined;
  let error = "";
  if (change && typeof change.key === "string") {
    await set(change.key, (change.value ?? null) as string | number | boolean | null).catch((cause: unknown) => {
      error = cause instanceof Error ? cause.message : String(cause);
    });
  }
  return { action: "answer", id: asked.id, settings: await appSettings(), error };
}
