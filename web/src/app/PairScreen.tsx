import { useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { ArrowLeftIcon, CircleHelpIcon, KeyboardIcon, QrCodeIcon, RotateCwIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { readPairingToken, writePairingToken } from "@/platform/browser-storage";
import { needsHomeScreen } from "@/platform/home-screen";
import { syncNativeNotificationToken } from "@/platform/native-notifications";
import { AuthError, DaemonApi, ForbiddenError } from "@/runtime/rpc-client";
import { connectLaptop, getOmpLocal, leaveComputer } from "@/platform/local-mode";

import { useBackLayer } from "./back-layer";
import { ConnectComputer, PairCommand } from "./ConnectComputer";
import { RunOnSwitcher } from "./RunOnSwitcher";
import { PairColumn, PairHeader } from "./PairSplash";
import { defaultDeviceName, isPairingLink, pairingCodeFrom } from "./pairing-link";
import { canScanQr, QrScanner } from "./QrScanner";
import { humanizeDaemonError } from "./ui/OwnedBySession";
import { ErrorNotice } from "./ui/ErrorNotice";
import { BottomSheet } from "./ui/Sheet";

// The code behind this credential is already spent, so the only way forward is
// another hand-off. Saying so keeps the retry from looking like a second
// pairing attempt the computer would refuse.
const NATIVE_SYNC_ERROR =
  "Couldn\u2019t finish pairing. Try again; you don\u2019t need a new code.";

const WRONG_CODE = "That code is wrong or expired.";

/** The repair variant sits in a Settings page, which already supplies the frame and the title. */
function RepairColumn({ children, testId }: { children: ReactNode; testId?: string }): JSX.Element {
  return <div data-testid={testId} className="flex flex-col gap-6">{children}</div>;
}

export function PairScreen({
  initialCode,
  autoConnect = false,
  repair = false,
  onConnected,
  beforePair,
  retainCredential,
}: {
  initialCode: string;
  /** The phone app scanned this code itself: redeem it without a second tap. */
  autoConnect?: boolean;
  /**
   * Re-pairing a phone that is already set up, from inside Settings: no
   * first-run hero or tips, and none of the Android per-computer flow (Back
   * there leaves the computer, which a repair must not do).
   */
  repair?: boolean;
  onConnected: (token: string) => void;
  beforePair?: () => Promise<void>;
  retainCredential?: (credential: string) => Promise<void>;
}) {
  const Column = repair ? RepairColumn : PairColumn;
  // A link that carried a code lands straight on the filled form.
  const [mode, setMode] = useState<"start" | "enter" | "scan">(initialCode ? "enter" : "start");
  const [code, setCode] = useState(initialCode);
  const [pairingHelp, setPairingHelp] = useState(false);
  const [name, setName] = useState(() => defaultDeviceName(navigator.userAgent));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unacknowledged, setUnacknowledged] = useState<string | null>(null);
  const [preservationFailed, setPreservationFailed] = useState(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const scannable = canScanQr();
  const connecting = useRef(false);
  const [homeScreenFirst] = useState(() => !repair && needsHomeScreen());
  // In the Android app, this page belongs to one computer.
  const [native] = useState(() => (repair ? null : getOmpLocal()));
  // System Back leaves the computer too, like the arrow.
  useBackLayer(Boolean(native), { base: true, onBack: () => native && leaveComputer(native) });

  /**
   * A pairing link for a DIFFERENT computer goes through the one connect
   * route (ConnectComputer): switch to it and pair there. Redeeming its code
   * here would pair with the wrong machine. True when that took over.
   */
  function switchesComputer(text: string): boolean {
    const link = text.trim();
    if (!native || !isPairingLink(link) || new URL(link).origin === window.location.origin) return false;
    const refusal = connectLaptop(native, link);
    if (refusal) setError(refusal);
    return true;
  }

  async function connect(entered: string) {
    if (switchesComputer(entered)) return;
    const pairCode = pairingCodeFrom(entered) ?? entered.trim();
    if (connecting.current || (!unacknowledged && (!pairCode || !name.trim()))) return;
    connecting.current = true;
    setBusy(true);
    setError(null);
    setPreservationFailed(false);
    let pending = unacknowledged;
    const priorCredential = readPairingToken();
    let preserving = false;
    try {
      if (pending) {
        await retainCredential?.(pending);
        if (!active.current || readPairingToken() !== priorCredential) return;
        writePairingToken(pending);
        await syncNativeNotificationToken(pending);
        if (readPairingToken() !== pending) return;
        setUnacknowledged(null);
        setCode("");
        onConnected(pending);
        return;
      }
      // Fail before consuming a one-use code if this browser cannot retain it.
      const probe = "omp-pulse-pairing-storage-check";
      localStorage.setItem(probe, "1");
      if (localStorage.getItem(probe) !== "1")
        throw new Error("Turn on site storage for this app, then try again.");
      localStorage.removeItem(probe);
      preserving = true;
      await beforePair?.();
      preserving = false;
      if (!active.current) return;
      const data = await new DaemonApi("").fetchJson<{ token: string }>("/api/pair", {
        method: "POST",
        body: JSON.stringify({ code: pairCode, name: name.trim() }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!active.current || readPairingToken() !== priorCredential) return;
      if (typeof data.token !== "string" || !data.token)
        throw new Error("Your computer didn\u2019t send a pairing. Try again.");
      // Keep the spent code's credential through every acknowledgement retry.
      pending = data.token;
      setUnacknowledged(data.token);
      await retainCredential?.(data.token);
      if (!active.current || readPairingToken() !== priorCredential) return;
      writePairingToken(data.token);
      await syncNativeNotificationToken(data.token);
      if (readPairingToken() !== data.token) return;
      setCode("");
      onConnected(data.token);
    } catch (cause) {
      if (pending) {
        setError(NATIVE_SYNC_ERROR);
        return;
      }
      if (preserving) {
        setPreservationFailed(true);
        setError("Couldn\u2019t keep a copy of your saved work, so nothing has changed.");
        return;
      }
      // A refused code is almost always a typo or an expired one: say so and
      // say how to get a new one, rather than a bare "Authentication failed".
      setError(
        cause instanceof AuthError || cause instanceof ForbiddenError
          ? WRONG_CODE
          : humanizeDaemonError(cause),
      );
    } finally {
      setBusy(false);
      connecting.current = false;
    }
  }

  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoConnect || !initialCode || autoStarted.current) return;
    autoStarted.current = true;
    void connect(initialCode);
    // Once, on arrival; `connect` reads the latest state itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (mode === "scan") {
    return (
      <QrScanner
        hint="The code from omp-pulse pair"
        onCancel={() => setMode("enter")}
        onScan={(text) => {
          const scanned = pairingCodeFrom(text);
          if (!scanned) return false;
          if (switchesComputer(text)) return true;
          setCode(scanned);
          if (unacknowledged) return false;
          setMode("enter");
          void connect(scanned);
          return true;
        }}
      />
    );
  }

  // A plain Android link still needs confirmation. Showing the scanner here
  // hid the supplied code after App had already removed it from the URL.
  // Codes scanned in Pulse are redeemed by the effect above instead.
  const confirmLink = Boolean(initialCode) && !autoConnect;
  if (native && !confirmLink && !unacknowledged && !error) {
    return (
      <PairColumn testId="pair-screen">
        <header className="flex flex-col gap-6 motion-safe:animate-fade-up">
          <div className="flex items-center justify-between gap-2 -mb-4">
            <Button variant="ghost" size="icon" aria-label="Back" data-testid="pair-back" className="bg-card" onClick={() => leaveComputer(native)}>
              <ArrowLeftIcon className="size-5" strokeWidth={1.75} />
            </Button>
            <RunOnSwitcher />
          </div>
          <h1 className="text-large-title font-semibold text-balance">{busy ? "Connecting\u2026" : "Connect your computer"}</h1>
        </header>
        {busy ? null : <ConnectComputer bridge={native} />}
      </PairColumn>
    );
  }

  const invalid = error !== null;
  return (
    // Top-aligned, not centred: a centred column jumped up when the error
    // appeared, moving every control under the thumb that just tapped Connect.
    <Column testId="pair-screen">
      <header className="flex flex-col gap-6 motion-safe:animate-fade-up">
        {native ? (
          // The way back out (and direct switch to other paired machines):
          // an unpaired or failed computer must never be a dead end.
          <div className="flex items-center justify-between gap-2 -mb-4">
            <Button variant="ghost" size="icon" aria-label="Back" data-testid="pair-back" className="bg-card" onClick={() => leaveComputer(native)}>
              <ArrowLeftIcon className="size-5" strokeWidth={1.75} />
            </Button>
            <RunOnSwitcher />
          </div>
        ) : null}
        {repair ? null : <PairHeader />}
        {repair ? null : (
          <h1 className="text-large-title font-semibold text-balance">{homeScreenFirst ? "Add Pulse to your Home Screen" : "Connect your computer"}</h1>
        )}
        {homeScreenFirst ? (
          <section data-testid="pair-home-screen" className="flex flex-col gap-2">
            <ol className="flex list-decimal flex-col gap-2 rounded-xl bg-card py-4 pl-9 pr-4 text-row">
              <li>Tap Share, then Add to Home Screen</li>
              <li>Open Pulse there</li>
              <li>Scan the code</li>
            </ol>
            {/* A code works once: spent in this tab, it is gone and alerts still cannot arrive. */}
            <p className="px-4 text-note text-tertiary">Notifications only work from the Home Screen.</p>
          </section>
        ) : confirmLink && !repair ? (
          <p className="text-body text-muted-foreground">Does this match the code on your computer?</p>
        ) : (
          <PairCommand />
        )}
      </header>
      {mode === "start" ? (
        <div className={cn("flex flex-col gap-3", !repair && "mt-auto")}>
          {scannable ? (
            <Button variant="primary" size="lg" className="w-full" onClick={() => setMode("scan")}>
              <QrCodeIcon data-icon="inline-start" />
              Scan code
            </Button>
          ) : null}
          <Button variant={scannable ? "secondary" : "primary"} size="lg" className="w-full" onClick={() => setMode("enter")}>
            <KeyboardIcon data-icon="inline-start" />
            Enter code
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-col gap-6 motion-safe:animate-fade-in"
          onSubmit={(event) => {
            event.preventDefault();
            void connect(code);
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="pairing-code" className="px-4 text-ui font-medium text-muted-foreground">
              Code
            </Label>
            <Input
              id="pairing-code"
              autoCapitalize="none"
              autoComplete="one-time-code"
              autoCorrect="off"
              spellCheck={false}
              value={code}
              maxLength={2048}
              disabled={busy || Boolean(unacknowledged)}
              aria-invalid={invalid || undefined}
              aria-describedby={invalid ? "pairing-code-error" : undefined}
              onChange={(event) => {
                setCode(event.target.value);
                setError(null);
              }}
              placeholder="Code or link"
              required
            />
            {error ? (
              <div id="pairing-code-error">
                <ErrorNotice message={error}
                  onRetry={preservationFailed ? () => void connect(code) : undefined}
                  action={!unacknowledged && !preservationFailed ? { label: "Help", icon: CircleHelpIcon, onClick: () => setPairingHelp(true) } : undefined} />
              </div>
            ) : null}
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="device-name" className="px-4 text-ui font-medium text-muted-foreground">
              This device
            </Label>
            <Input
              id="device-name"
              value={name}
              maxLength={80}
              disabled={busy || Boolean(unacknowledged)}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              required
            />
          </div>
          <div className="flex flex-col gap-3 pt-1">
            <Button
              // Connecting this tab spends the code where alerts cannot work.
              variant={homeScreenFirst ? "secondary" : "primary"}
              size="lg"
              className="w-full"
              type="submit"
              disabled={busy || (!unacknowledged && (!code.trim() || !name.trim()))}
            >
              {busy ? (
                <Spinner data-icon="inline-start" label={null} />
              ) : unacknowledged ? (
                <RotateCwIcon data-icon="inline-start" />
              ) : null}
              {busy ? (unacknowledged ? "Finishing\u2026" : repair ? "Repairing\u2026" : "Connecting\u2026") : unacknowledged ? "Try again" : repair ? "Repair pairing" : homeScreenFirst ? "Connect without notifications" : "Connect"}
            </Button>
            {scannable ? (
              <Button variant="ghost" size="lg" className="w-full" disabled={busy || Boolean(unacknowledged)} onClick={() => setMode("scan")}>
                <QrCodeIcon data-icon="inline-start" />
                Scan the code
              </Button>
            ) : null}
          </div>
        </form>
      )}
      <BottomSheet open={pairingHelp} onOpenChange={setPairingHelp} title="New code">
        <div className="space-y-4 pb-2">
          <PairCommand />
          <p className="text-note text-tertiary">
            A code works once, for five minutes.{repair ? "" : " A connected device can make one too: Settings › Computer › Pair another device."}
          </p>
        </div>
      </BottomSheet>
    </Column>
  );
}
