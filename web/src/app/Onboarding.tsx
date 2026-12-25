import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JSX, ReactNode } from "react";
import { ArrowLeftIcon, BatteryIcon, BellIcon, MonitorIcon, RotateCwIcon, SmartphoneIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { startVisibleInterval } from "@/runtime/visible-interval";

import { formatDownloadSize, parseComputerStatuses, readLocalAccess, readLocalState, switchComputer } from "../platform/local-mode";
import type { ComputerStatus, LocalAccess, LocalAccessKind, LocalState, OmpLocalBridge } from "../platform/local-mode";
import { useBackLayer } from "./back-layer";
import { ConnectComputer } from "./ConnectComputer";
import { bridgeSignInTransport, ProviderSignIn } from "./ProviderSignIn";
import { computerName } from "./session-format";
import { ErrorNotice } from "./ui/ErrorNotice";
import { Row, RowGroup } from "./ui/Row";
import { StatusDot } from "./ui/Status";

type Step = "welcome" | "laptop" | "preparing" | "model" | "extras";

const PREVIOUS: Record<Exclude<Step, "welcome">, Step> = {
  laptop: "welcome",
  preparing: "welcome",
  model: "welcome",
  extras: "model",
};

/**
 * Bundled run-location chooser, on first run or after stopping phone mode.
 * With no daemon behind it, this screen talks only to the `OmpLocal` bridge.
 * Choosing a mode restarts the app into that mode's URL.
 */
export function Onboarding({ bridge }: { bridge: OmpLocalBridge }): JSX.Element {
  const [step, setStep] = useState<Step>("welcome");
  const [state, setState] = useState(() => readLocalState(bridge));
  // Phone mode was stopped, not never set up: the runtime, chats and sign-ins
  // are already here, so resuming skips model and permission setup. Captured
  // once; a fresh install becomes `installed` midway and must keep its steps.
  const [resuming] = useState(() => state?.supported === true && state.installed);

  const back = () => {
    if (step !== "welcome") setStep(PREVIOUS[step]);
  };
  // System Back walks the same steps as the on-screen arrow; on the first
  // step it falls through to the shell, which leaves the app.
  useBackLayer(step !== "welcome", { base: true, onBack: back });

  // Only the steps that show runtime progress need it live.
  useEffect(() => {
    if (step !== "preparing") return;
    return startVisibleInterval(() => setState(readLocalState(bridge)), 500, { tickOnShow: true });
  }, [bridge, step]);

  useEffect(() => {
    if (step !== "preparing" || state?.phase !== "ready") return;
    // Restarts the app into the on-phone daemon's page.
    if (resuming) bridge.setMode("phone");
    else setStep("model");
  }, [bridge, resuming, step, state?.phase]);

  const runHere = () => {
    bridge.prepare();
    setState(readLocalState(bridge));
    setStep("preparing");
  };

  return (
    // Top-aligned like the pair screen, so a step's error never shifts the
    // controls under the thumb; the step's action sits at the bottom.
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col gap-7 bg-background px-4 pb-[max(2rem,env(safe-area-inset-bottom))] pt-[max(3rem,calc(env(safe-area-inset-top)+2rem))]">
      {step === "welcome" ? (
        <Welcome bridge={bridge} state={state} resuming={resuming} onPhone={runHere} onLaptop={() => setStep("laptop")} />
      ) : step === "laptop" ? (
        <ConnectLaptop bridge={bridge} onBack={back} />
      ) : step === "preparing" ? (
        <Preparing state={state} resuming={resuming} onRetry={runHere} onBack={back} />
      ) : step === "model" ? (
        <ConnectModel bridge={bridge} onBack={back} onDone={() => setStep("extras")} />
      ) : (
        <Extras bridge={bridge} onBack={back} />
      )}
    </main>
  );
}

function Welcome({
  bridge,
  state,
  resuming,
  onPhone,
  onLaptop,
}: {
  bridge: OmpLocalBridge;
  state: LocalState | null;
  resuming: boolean;
  onPhone: () => void;
  onLaptop: () => void;
}): JSX.Element {
  const supported = state?.supported === true;
  const download = !resuming && state && state.downloadBytes > 0 ? formatDownloadSize(state.downloadBytes) : null;
  // Show saved computers on the stopped-phone screen, or whenever more than one
  // computer is already paired so a failed machine never traps a multi-machine
  // user who hasn't installed phone mode.
  const computers = state?.computers ?? [];
  const saved = resuming || computers.length > 1 ? computers : [];
  return (
    <>
      <div className="flex flex-col gap-5">
        <img
          src="./icon.svg"
          alt=""
          aria-hidden
          className="size-12 rounded-xl"
        />
        <Header
          title={resuming ? "Phone mode is off" : "Your coding agent, on your phone"}
          lead={
            resuming
              ? "Your chats, files and sign-ins are still here."
              : supported
                ? undefined
                : "This phone can\u2019t run omp itself."
          }
        />
      </div>
      {saved.length > 0 ? <SavedComputers bridge={bridge} urls={saved} /> : null}
      <div className="mt-auto flex flex-col gap-3">
        {supported ? (
          <>
            <Button variant="primary" size="lg" className="w-full" onClick={onPhone} data-testid="onboarding-phone">
              <SmartphoneIcon data-icon="inline-start" />
              Run on this phone{download ? ` (${download})` : ""}
            </Button>
            <Button variant="secondary" size="lg" className="w-full" onClick={onLaptop} data-testid="onboarding-laptop">
              <MonitorIcon data-icon="inline-start" />
              {saved.length > 0 ? "Connect another computer" : "Connect a computer"}
            </Button>
          </>
        ) : (
          <Button variant="primary" size="lg" className="w-full" onClick={onLaptop} data-testid="onboarding-laptop">
            <MonitorIcon data-icon="inline-start" />
            Connect a computer
          </Button>
        )}
      </div>
    </>
  );
}

const STATUS_LABEL: Record<ComputerStatus, string> = { checking: "Checking…", online: "Online", offline: "Offline" };

/**
 * The computers this phone is already paired with, each with whether it
 * answers right now. The check is advisory: an offline computer stays
 * selectable (it may be back by the time you tap), and nothing is chosen
 * until you tap one. The native check runs only while this list is on screen
 * and visible, and is cancelled on hide and unmount.
 */
function SavedComputers({ bridge, urls }: { bridge: OmpLocalBridge; urls: string[] }): JSX.Element {
  // Raw JSON: an unchanged answer is the same string, so React skips the render.
  const [raw, setRaw] = useState("{}");
  const statuses = useMemo(() => parseComputerStatuses(raw), [raw]);
  const [refusal, setRefusal] = useState<{ url: string; message: string } | null>(null);
  const switched = useRef(false);

  useEffect(() => {
    const poll = () => setRaw(bridge.computerStatus(true));
    const onHidden = () => {
      if (document.visibilityState !== "hidden") return;
      bridge.computerStatus(false);
      setRaw("{}");
    };
    document.addEventListener("visibilitychange", onHidden);
    if (document.visibilityState !== "hidden") poll();
    const stop = startVisibleInterval(poll, 1000, { tickOnShow: true });
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onHidden);
      bridge.computerStatus(false);
    };
  }, [bridge]);

  const choose = (url: string) => {
    // The shell restarts onto the computer; a second tap must not restart again.
    if (switched.current) return;
    const message = switchComputer(bridge, url);
    if (message === null) switched.current = true;
    setRefusal(message === null ? null : { url, message });
  };

  return (
    <div className="flex flex-col gap-2">
      <RowGroup title="Your computers" testId="onboarding-computer-list">
        {urls.map((url, index) => {
          const { host, hostname } = new URL(url);
          const name = computerName(hostname);
          const status = statuses[url] ?? "checking";
          return (
            <Row
              key={url}
              leading={<MonitorIcon />}
              title={name}
              subtitle={host === name ? undefined : host}
              trailing={
                <span
                  className="flex items-center gap-2"
                  data-testid={`onboarding-computer-status-${index}`}
                  data-status={status}
                >
                  {status === "online" ? <StatusDot tone="success" /> : null}
                  {STATUS_LABEL[status]}
                </span>
              }
              chevron
              onClick={() => choose(url)}
              testId={`onboarding-computer-${index}`}
            />
          );
        })}
      </RowGroup>
      {refusal ? (
        <ErrorNotice
          message={refusal.message}
          onRetry={() => choose(refusal.url)}
          testId="onboarding-computer-error"
        />
      ) : null}
    </div>
  );
}

function ConnectLaptop({ bridge, onBack }: { bridge: OmpLocalBridge; onBack: () => void }): JSX.Element {
  return (
    <div className="flex flex-1 flex-col gap-7">
      <Header onBack={onBack} title="Connect your computer" />
      <ConnectComputer bridge={bridge} />
    </div>
  );
}

function Preparing({
  state,
  resuming,
  onRetry,
  onBack,
}: {
  state: LocalState | null;
  resuming: boolean;
  onRetry: () => void;
  onBack: () => void;
}): JSX.Element {
  const failed = state?.phase === "error";
  const progress = state && state.progress >= 0 ? state.progress : null;
  return (
    <>
      {/* The progress number is this step's hero, so its title steps down. */}
      <Header
        onBack={onBack}
        title={resuming ? "Starting omp" : "Setting up omp"}
        lead={resuming ? undefined : "This takes a few minutes, once."}
        compact
      />
      {failed ? (
        <ErrorNotice message={state?.error || "omp couldn\u2019t start on this phone."} />
      ) : (
        <div className="flex flex-col gap-3" aria-live="polite">
          {/* The one number this screen is about. */}
          <span className="text-large-title font-semibold tabular-nums">
            {progress !== null ? `${progress}%` : <Spinner className="size-8 text-muted-foreground" />}
          </span>
          <div className="h-1 overflow-hidden rounded-full bg-foreground/12">
            <div
              className="h-full bg-primary transition-[width] duration-300"
              style={{ width: `${progress ?? 0}%` }}
            />
          </div>
          <p className="text-note text-tertiary">{state?.message || "Preparing…"}</p>
        </div>
      )}
      {failed ? (
        <Button variant="primary" size="lg" className="mt-auto w-full" onClick={onRetry} data-testid="onboarding-retry">
          <RotateCwIcon data-icon="inline-start" />
          Try again
        </Button>
      ) : null}
    </>
  );
}

function ConnectModel({
  bridge,
  onBack,
  onDone,
}: {
  bridge: OmpLocalBridge;
  onBack: () => void;
  onDone: () => void;
}): JSX.Element {
  const [signedIn, setSignedIn] = useState(false);
  const transport = useMemo(() => bridgeSignInTransport(bridge), [bridge]);
  return (
    <>
      <Header onBack={onBack} title="Connect a model" />
      <ProviderSignIn transport={transport} active onStatus={setSignedIn} />
      <div className="mt-auto">
        {signedIn ? (
          <Button variant="primary" size="lg" className="w-full" onClick={onDone} data-testid="onboarding-continue">
            Continue
          </Button>
        ) : (
          <Button variant="secondary" size="lg" className="w-full" onClick={onDone} data-testid="onboarding-skip">
            Skip
          </Button>
        )}
      </div>
    </>
  );
}

const EXTRAS: readonly { kind: LocalAccessKind; icon: ReactNode; label: string }[] = [
  { kind: "notifications", icon: <BellIcon />, label: "Notifications" },
  { kind: "battery", icon: <BatteryIcon />, label: "Run in the background" },
];

function Extras({ bridge, onBack }: { bridge: OmpLocalBridge; onBack: () => void }): JSX.Element {
  const [access, setAccess] = useState<LocalAccess | null>(() => readLocalAccess(bridge));
  const [starting, setStarting] = useState(false);

  // Each grant leaves for a system screen or prompt; re-read when it returns
  // (the show itself re-reads) and while visible, never while away.
  useEffect(() => {
    return startVisibleInterval(() => setAccess(readLocalAccess(bridge)), 1000, { tickOnShow: true });
  }, [bridge]);

  return (
    <>
      <Header onBack={onBack} title="Ready to start" />
      {access ? (
        <RowGroup>
          {EXTRAS.map((row) => (
            <Row
              key={row.kind}
              leading={row.icon}
              title={row.label}
              trailing={access[row.kind] ? "On" : <span className="flex h-8 items-center rounded-full bg-foreground/10 px-3.5 text-ui font-medium text-foreground">Allow</span>}
              onClick={access[row.kind] ? undefined : () => bridge.grant(row.kind)}
              testId={`onboarding-access-${row.kind}`}
            />
          ))}
        </RowGroup>
      ) : null}
      <Button
        variant="primary"
        size="lg"
        className="mt-auto w-full"
        disabled={starting}
        onClick={() => {
          setStarting(true);
          // Restarts the app into the on-phone daemon's page.
          bridge.setMode("phone");
        }}
        data-testid="onboarding-start"
      >
        {starting ? <Spinner data-icon="inline-start" /> : null}
        {starting ? "Starting…" : "Start"}
      </Button>
    </>
  );
}

function Header({
  title,
  lead,
  onBack,
  compact = false,
}: {
  title: string;
  /** What the title and the buttons leave open. Most steps have nothing to add. */
  lead?: string;
  onBack?: () => void;
  /** A step whose hero is something else (a progress number) uses the screen-title size. */
  compact?: boolean;
}): JSX.Element {
  return (
    <header className="flex flex-col gap-4 motion-safe:animate-fade-up">
      {onBack ? (
        <Button variant="ghost" size="icon" aria-label="Back" onClick={onBack} className="bg-card">
          <ArrowLeftIcon className="size-5" strokeWidth={1.75} />
        </Button>
      ) : (
        <div className="h-10" aria-hidden />
      )}
      <div className="flex flex-col gap-2">
        <h1 className={`${compact ? "text-title" : "text-large-title"} font-semibold text-balance`}>{title}</h1>
        {lead ? <p className="text-body text-muted-foreground">{lead}</p> : null}
      </div>
    </header>
  );
}
