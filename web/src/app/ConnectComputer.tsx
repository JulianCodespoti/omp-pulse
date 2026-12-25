import { useMachineSwitch } from "./use-machine-switch";
import { useState } from "react";
import type { JSX } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, CopyIcon, LinkIcon, QrCodeIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

import { connectLaptop } from "../platform/local-mode";
import type { OmpLocalBridge } from "../platform/local-mode";
import { isPairingLink } from "./pairing-link";
import { canScanQr, QrScanner } from "./QrScanner";
import { ErrorNotice } from "./ui/ErrorNotice";

const PAIR_COMMAND = "omp-pulse pair";

/** Where a code comes from: the one line to run on the computer, a tap from the clipboard. */
export function PairCommand(): JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-ui text-muted-foreground">On your computer, run</p>
      <button
        type="button"
        className="press-bounce inline-flex min-h-11 items-center gap-3 rounded-full bg-card px-4 font-mono text-code text-foreground"
        aria-label={`Copy ${PAIR_COMMAND}`}
        onClick={() => {
          void navigator.clipboard?.writeText(PAIR_COMMAND).then(() => setCopied(true), () => undefined);
        }}
      >
        {PAIR_COMMAND}
        {copied ? <CheckIcon aria-hidden className="size-4 text-success" strokeWidth={1.75} /> : <CopyIcon aria-hidden className="size-4 text-tertiary" strokeWidth={1.75} />}
      </button>
    </div>
  );
}

/**
 * Connecting this phone to a computer in one scan. `omp-pulse pair` on the
 * computer shows a QR code of `https://<computer>/app/#pair=CODE`; scanning
 * it saves the address, switches to computer mode and pairs, with nothing
 * typed. Pasting the same link does the same. This is the ONLY way a computer
 * is added (the pair screen's scanner routes here too): a typed address, then
 * a second screen for the code, was the old way and is gone.
 */
export function ConnectComputer({ bridge }: { bridge: OmpLocalBridge }): JSX.Element {
  const [scanning, setScanning] = useState(false);
  const [typing, setTyping] = useState(() => !canScanQr());
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const changeMachine = useMachineSwitch();
  const submit = (value: string) => {
    const trimmed = value.trim();
    if (!isPairingLink(trimmed)) {
      setError("That isn’t the link omp-pulse pair prints.");
      return;
    }
    setError(null);
    setBusy(true);
    changeMachine(() => connectLaptop(bridge, trimmed), (refusal) => {
      setError(refusal);
      setBusy(false);
    });
  };

  if (scanning) {
    // Portaled: inside a sheet, a transformed ancestor would confine the
    // scanner's `fixed inset-0` to the sheet instead of the screen.
    return createPortal(
      <QrScanner
        hint={`The code from ${PAIR_COMMAND}`}
        onCancel={() => {
          setScanning(false);
          setTyping(true);
        }}
        onScan={(scanned) => {
          // Not a pairing link: keep looking (the scanner says so).
          if (!isPairingLink(scanned.trim())) return false;
          setScanning(false);
          submit(scanned);
          return true;
        }}
      />,
      document.body,
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-6" data-testid="connect-computer">
      <PairCommand />
      {error ? <ErrorNotice message={error} /> : null}
      {typing ? (
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            submit(text);
          }}
        >
          <Input
            aria-label="Pairing link"
            placeholder="Paste the link"
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
            value={text}
            disabled={busy}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
            data-testid="connect-computer-link"
          />
          <Button type="submit" variant="primary" size="lg" className="w-full" disabled={busy || !text.trim()}>
            {busy ? <Spinner data-icon="inline-start" /> : null}
            {busy ? "Connecting\u2026" : "Connect"}
          </Button>
        </form>
      ) : null}
      {canScanQr() ? (
        <div className={cn("flex flex-col gap-3", !typing && "mt-auto")}>
          {typing ? null : (
            <Button variant="primary" size="lg" className="w-full" disabled={busy} onClick={() => setScanning(true)} data-testid="connect-computer-scan">
              {busy ? <Spinner data-icon="inline-start" /> : <QrCodeIcon data-icon="inline-start" />}
              {busy ? "Connecting\u2026" : "Scan code"}
            </Button>
          )}
          <Button
            variant={typing ? "ghost" : "secondary"}
            size="lg"
            className="w-full"
            disabled={busy}
            onClick={() => {
              setTyping((now) => !now);
              setError(null);
            }}
          >
            {typing ? <QrCodeIcon data-icon="inline-start" /> : <LinkIcon data-icon="inline-start" />}
            {typing ? "Scan the code" : "Paste the link"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
