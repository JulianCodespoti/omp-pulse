import { useState, type JSX, type ReactNode } from "react";
import { ArrowUpIcon, CheckIcon, ChevronRightIcon, RotateCcwIcon } from "lucide-react";

import { cn } from "@/lib/utils";

import {
  ACCENTS,
  AUTO_SCROLL,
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
  PRESETS,
  SESSION_TIME,
  STREAMING,
  TEXT_SIZES,
  THINKING,
  TURN_FOOTER,
  USER_BUBBLES,
  customAccentTokens,
  matchingPreset,
  resetAppearance,
  setAppearance,
  useAppearance,
  type Accent,
  type Appearance,
  type Choice,
} from "../platform/appearance";
import { AgentAvatar } from "./parts/Bubble";
import { AGENT_BUBBLE, AGENT_THREAD } from "./parts/prose";
import { DetentSlider } from "./ui/DetentSlider";
import { FieldRow, Row, RowGroup, SwitchRow } from "./ui/Row";
import { Segmented } from "./ui/Segmented";
import { ChoiceRow } from "./ui/SelectRow";
import { ConfirmSheet } from "./ui/Sheet";

type Tab = "look" | "text" | "chat" | "controls";
const TABS: readonly Choice<Tab>[] = [
  { value: "look", label: "Look" },
  { value: "text", label: "Text" },
  { value: "chat", label: "Chat" },
  { value: "controls", label: "Controls" },
];

const TOGGLE_ID = {
  wrapCode: "wrap", haptics: "haptics", colourMarkdown: "colour-markdown", foldWork: "fold-work", sessionLine: "session-line",
} as const;

/**
 * Settings → Appearance. Every control writes through setAppearance, which
 * applies it at once; the pinned preview is built from the same type roles,
 * tokens and spacing variable as the transcript, so it changes with them.
 * Tabs instead of one long page: with ~25 choices the preview scrolled away
 * from most of the controls it was there to preview.
 */
export function AppearanceSettings(): JSX.Element {
  const appearance = useAppearance();
  const [tab, setTab] = useState<Tab>("look");
  const [confirmReset, setConfirmReset] = useState(false);
  const isDefault = (Object.keys(DEFAULT_APPEARANCE) as (keyof Appearance)[]).every(
    (key) => appearance[key] === DEFAULT_APPEARANCE[key],
  );
  // One ChoiceRow dropdown per enum choice, keeping every setting row uniform.
  const choose = <K extends keyof Appearance>(key: K, label: string, options: readonly Choice<Appearance[K] & string>[], help?: string) => {
    const id = `appearance-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    return (
      <ChoiceRow
        title={label}
        subtitle={help}
        testId={id}
        optionTestIdPrefix={id}
        options={options}
        value={appearance[key] as Appearance[K] & string}
        onChange={(value) => setAppearance({ [key]: value } as Partial<Appearance>)}
      />
    );
  };
  const slide = <K extends keyof Appearance>(key: K, label: string, options: readonly Choice<Appearance[K] & string>[]) => (
    <div className="px-4 py-3.5">
      <DetentSlider
        label={label}
        ariaLabel={label}
        testId={`appearance-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`}
        options={options}
        value={appearance[key] as Appearance[K] & string}
        onChange={(value) => setAppearance({ [key]: value } as Partial<Appearance>)}
      />
    </div>
  );
  const toggle = (key: keyof typeof TOGGLE_ID, title: string, subtitle?: string) => (
    <SwitchRow
      title={title}
      subtitle={subtitle}
      testId={`appearance-${TOGGLE_ID[key]}`}
      checked={appearance[key]}
      onCheckedChange={(checked) => setAppearance({ [key]: checked })}
    />
  );
  return (
    <div className="flex flex-col gap-6">
      <div className="sticky top-0 z-10 -mx-4 -mt-2 flex flex-col gap-3 bg-background px-4 pb-3 pt-2">
        <AppearancePreview appearance={appearance} />
        <Segmented aria-label="Appearance section" testId="appearance-tabs" options={TABS} value={tab} onChange={setTab} />
      </div>

      {tab === "look" ? (
        <>
          <PresetPicker appearance={appearance} />
          <RowGroup title="Colour" inset>
            <FieldRow label="Accent">
              <AccentPicker value={appearance.accent} hue={appearance.accentHue} onChange={(accent) => setAppearance({ accent })} />
            </FieldRow>
            {appearance.accent === "custom" ? (
              <FieldRow label="Hue">
                <HueSlider value={appearance.accentHue} onChange={(accentHue) => setAppearance({ accentHue })} />
              </FieldRow>
            ) : null}
            {choose("background", "Background", BACKGROUNDS)}
            {choose("contrast", "Contrast", CONTRASTS)}
            {toggle("colourMarkdown", "Coloured markdown")}
          </RowGroup>
          <RowGroup title="Shape" inset>
            {slide("corners", "Corners", CORNERS)}
            {choose("messageStyle", "Message style", MESSAGE_STYLES)}
            {choose("userBubble", "Your messages", USER_BUBBLES)}
          </RowGroup>
        </>
      ) : null}

      {tab === "text" ? (
        <RowGroup title="Text" inset>
          {slide("textSize", "Text size", TEXT_SIZES)}
          {choose("font", "Font", FONTS)}
          {slide("lineSpacing", "Line spacing", LINE_SPACING)}
          {choose("density", "Density", DENSITIES)}
          {slide("codeSize", "Code size", CODE_SIZES)}
          {toggle("wrapCode", "Wrap code and diffs")}
        </RowGroup>
      ) : null}

      {tab === "chat" ? (
        <RowGroup title="Conversation" inset>
          {choose("streaming", "Streaming", STREAMING)}
          {choose("autoScroll", "Auto-scroll", AUTO_SCROLL)}
          {toggle("foldWork", "Fold work")}
          {choose("thinking", "Thinking", THINKING)}
          {choose("longReplies", "Long replies", LONG_REPLIES)}
          {choose("turnFooter", "Turn footer", TURN_FOOTER)}
        </RowGroup>
      ) : null}

      {tab === "controls" ? (
        <>
          <RowGroup title="Composer" inset>
            {choose("enterKey", "Enter key", ENTER_KEY)}
          </RowGroup>
          <RowGroup title="Sessions" inset>
            {choose("sessionTime", "Last active", SESSION_TIME)}
            {toggle("sessionLine", "Status line", "What a chat asks, does or found, under its title")}
          </RowGroup>
          <RowGroup title="Motion & feel" inset>
            {choose("motion", "Reduce motion", MOTION)}
            {toggle("haptics", "Haptics")}
          </RowGroup>
        </>
      ) : null}

      <RowGroup inset>
        <Row
          leading={<RotateCcwIcon />}
          title="Reset everything to defaults"
          disabled={isDefault}
          onClick={() => setConfirmReset(true)}
          testId="appearance-reset"
        />
      </RowGroup>
      <ConfirmSheet
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="Reset appearance?"
        description="Every choice on this page goes back to its default. Your conversations are untouched."
        confirmLabel="Reset"
        onConfirm={() => {
          resetAppearance();
          setConfirmReset(false);
        }}
        testId="appearance-reset-confirm"
      />
    </div>
  );
}

/** Presets set the look in one tap; the tick follows whichever one is exactly current. */
function PresetPicker({ appearance }: { appearance: Appearance }): JSX.Element {
  const current = matchingPreset(appearance);
  return (
    <RowGroup title="Presets" inset>
      <div role="radiogroup" aria-label="Preset" data-testid="appearance-presets" className="grid grid-cols-2 gap-2 p-3">
        {PRESETS.map((preset) => {
          const checked = preset.value === current;
          return (
            <button
              key={preset.value}
              type="button"
              role="radio"
              aria-checked={checked}
              data-value={preset.value}
              onClick={() => setAppearance(preset.patch)}
              className={cn(
                "pressable flex min-h-12 items-center justify-between gap-2 rounded-lg bg-surface-2/65 px-3.5 py-2 text-left text-ui outline-none transition-[background-color,box-shadow] duration-[var(--dur-fast)] [-webkit-tap-highlight-color:transparent]",
                "focus-visible:ring-2 focus-visible:ring-ring",
                checked ? "bg-surface-2 font-medium ring-1.5 ring-foreground/85" : "ring-1 ring-border-subtle",
              )}
            >
              <span className="min-w-0 truncate">{preset.label}</span>
              {checked ? <CheckIcon aria-hidden className="size-4 shrink-0 text-primary-text" /> : null}
            </button>
          );
        })}
      </div>
    </RowGroup>
  );
}

/** A native range input: keyboard, TalkBack and drag all come with it. */
function HueSlider({ value, onChange }: { value: number; onChange: (hue: number) => void }): JSX.Element {
  return (
    <input
      type="range"
      min={0}
      max={359}
      step={1}
      value={value}
      aria-label="Accent hue"
      aria-valuetext={`${value} degrees`}
      data-testid="appearance-accent-hue"
      onChange={(event) => onChange(Number(event.currentTarget.value))}
      className="h-11 w-full cursor-pointer appearance-none bg-transparent outline-none focus-visible:[&::-webkit-slider-thumb]:ring-2 focus-visible:[&::-webkit-slider-thumb]:ring-ring [&::-webkit-slider-runnable-track]:h-3 [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:bg-[image:var(--hue-track)] [&::-webkit-slider-thumb]:-mt-2 [&::-webkit-slider-thumb]:size-7 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-foreground [&::-webkit-slider-thumb]:bg-primary"
      style={{ ["--hue-track" as string]: HUE_TRACK }}
    />
  );
}

// The track is the custom accent's own fill at each hue, so it shows what you get.
const HUE_TRACK = `linear-gradient(to right, ${Array.from({ length: 13 }, (_, i) => customAccentTokens(i * 30).primary).join(", ")})`;

/** Swatches paint from the same tokens the accent sets on <html> (styles.css). */
const SWATCH: Record<Accent, string> = {
  // White buttons, blue links.
  chatgpt: "linear-gradient(135deg, oklch(1 0 0) 50%, oklch(0.718 0.154 248) 50%)",
  violet: "oklch(0.58 0.23 299)",
  magenta: "oklch(0.56 0.2 330)",
  cyan: "oklch(0.52 0.085 205)",
  mono: "oklch(0.9 0.01 285)",
  // Replaced by the chosen hue once picked; a wheel until then.
  custom: "conic-gradient(oklch(0.6 0.17 0), oklch(0.6 0.17 90), oklch(0.6 0.17 180), oklch(0.6 0.17 270), oklch(0.6 0.17 360))",
};

function AccentPicker({ value, hue, onChange }: { value: Accent; hue: number; onChange: (accent: Accent) => void }): JSX.Element {
  return (
    <div role="radiogroup" aria-label="Accent" data-testid="appearance-accent" className="flex flex-wrap gap-2">
      {ACCENTS.map((accent) => {
        const checked = accent.value === value;
        return (
          <button
            key={accent.value}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={accent.label}
            data-value={accent.value}
            onClick={() => onChange(accent.value)}
            className={cn(
              "flex size-11 items-center justify-center rounded-full outline-none [-webkit-tap-highlight-color:transparent]",
              "focus-visible:ring-2 focus-visible:ring-ring",
              checked ? "ring-2 ring-foreground" : "ring-1 ring-hairline",
            )}
          >
            <span aria-hidden className="size-8 rounded-full" style={{ background: accent.value === "custom" && value === "custom" ? customAccentTokens(hue).primary : SWATCH[accent.value] }} />
          </button>
        );
      })}
    </div>
  );
}

/**
 * A static mini conversation that obeys the current choices: the real
 * transcript's bubble, type roles, accent tokens and --gap-scale spacing.
 */
function AppearancePreview({ appearance }: { appearance: Appearance }): JSX.Element {
  const gap = { gap: "calc(12px * var(--gap-scale))" };
  const bubbles = appearance.messageStyle === "bubbles";
  return (
    // Pinned (by its parent) so each change shows while its control is on
    // screen; capped so Larger text cannot crowd out the controls it previews.
    <div aria-hidden data-testid="appearance-preview">
      <div className="flex max-h-[40vh] flex-col overflow-hidden rounded-lg bg-background p-4 ring-1 ring-hairline" style={gap}>
        <p className={cn("ml-auto max-w-[85%] px-4 py-2.5 text-body", bubbles ? "rounded-[calc(1.125rem*var(--radius-scale,1))] rounded-br-md bg-user-bubble" : "rounded-xl bg-user-bubble")}>Can you check the failing test?</p>
        {bubbles ? (
          <span className="-mb-2 pl-8 text-meta text-muted-foreground">omp · Opus 4.5</span>
        ) : null}
        <div className={cn("flex flex-col", bubbles && AGENT_THREAD)} style={gap}>
        {appearance.thinking === "hidden" ? null : (
          <div className="flex flex-col gap-1 text-meta text-muted-foreground">
            <span className="flex items-center gap-1">
              Thought for 12s
              <ChevronRightIcon className={cn("size-3.5", appearance.thinking === "latest" && "rotate-90")} />
            </span>
            {appearance.thinking === "latest" ? (
              <span className="border-l-2 border-hairline pl-2">The timer is never advanced, so the retry never fires.</span>
            ) : null}
          </div>
        )}
        {appearance.foldWork ? (
          <span className="flex items-center gap-1 text-meta text-muted-foreground">
            Worked for 12s · Read 1 file, ran 1 command
            <ChevronRightIcon className="size-3.5" />
          </span>
        ) : (
          <ul className="flex flex-col gap-1 font-mono text-code text-muted-foreground">
            <li>read retry.test.ts</li>
            <li>bash npm test -- retry</li>
          </ul>
        )}
        </div>
        {bubbles ? (
          <div className="flex items-end gap-2">
            <AgentAvatar />
            <p className={cn("text-body", AGENT_BUBBLE)}>
          The timer in <code className="rounded-sm bg-surface-2 px-1 font-mono text-code">retry.ts</code> <strong data-streamdown="strong" className="font-medium">never fires</strong>. I’ll fake the clock and{" "}
          <StreamingTail streaming={appearance.streaming}>run it again.</StreamingTail>
        </p>
          </div>
        ) : (
          <p className="text-body">
          The timer in <code className="rounded-sm bg-surface-2 px-1 font-mono text-code">retry.ts</code> <strong data-streamdown="strong" className="font-medium">never fires</strong>. I’ll fake the clock and{" "}
          <StreamingTail streaming={appearance.streaming}>run it again.</StreamingTail>
        </p>
        )}
        {appearance.turnFooter === "full" ? (
          <span className="-mt-1 text-meta text-muted-foreground">Worked for 12s · 48 tok/s</span>
        ) : null}
        <div className="flex items-center gap-2 rounded-full bg-surface-2 py-1 pl-4 pr-1">
          <span className="min-w-0 flex-1 text-meta text-muted-foreground">Message</span>
          <span className="flex size-7 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <ArrowUpIcon className="size-4" />
          </span>
        </div>
      </div>
    </div>
  );
}

function StreamingTail({ streaming, children }: { streaming: Appearance["streaming"]; children: string }): JSX.Element {
  if (streaming === "fade") return <span className="opacity-40">{children}</span>;
  if (streaming === "caret" || streaming === "smooth") {
    return (
      <>
        {children}
        <span className="ml-0.5 inline-block h-[1em] w-[0.5em] translate-y-[0.15em] bg-foreground/70" />
      </>
    );
  }
  return <>{children}</>;
}
