import { useCallback, useEffect, useMemo, useState, type JSX } from "react";

import { readPairingToken } from "@/platform/browser-storage";
import { formatBytes } from "@/platform/data-meter";
import { setTelemetry } from "@/platform/telemetry";
import { DaemonApi } from "@/runtime/rpc-client";
import { showErrorToast, showToast } from "./Notices";
import { Row, RowGroup, SwitchRow } from "./ui/Row";

interface Recording {
  enabled: boolean;
  bytes: number;
  limitBytes: number;
  /** When the oldest row still kept was written; null while nothing is. */
  since: number | null;
}

/** The recording's switch (`src/telemetry.rs`). It belongs to the computer, so it covers every device connected to it. */
export function RecordingSettings(): JSX.Element | null {
  const api = useMemo(() => new DaemonApi(readPairingToken()), []);
  const [recording, setRecording] = useState<Recording | null>(null);
  const [busy, setBusy] = useState(false);
  const adopt = useCallback((answer: { telemetry: Recording }) => {
    setRecording(answer.telemetry);
    setTelemetry(answer.telemetry.enabled);
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    // Out of reach is the Connection row's news, above this one.
    void api.fetchJson<{ telemetry: Recording }>("/api/telemetry", { signal: abort.signal }).then(adopt, () => undefined);
    return () => abort.abort();
  }, [api, adopt]);

  async function change(init: RequestInit, done?: string) {
    setBusy(true);
    try {
      adopt(await api.fetchJson<{ telemetry: Recording }>("/api/telemetry", init));
      if (done) showToast(done, "success");
    } catch (error) {
      showErrorToast(error);
    } finally {
      setBusy(false);
    }
  }

  if (!recording) return null;
  return (
    <RowGroup
      inset
      title="Help fix Pulse"
      testId="recording"
      footer="Saves timings, errors, taps, model searches and screen movement on your computer, so an agent there can find what went wrong. Never your messages or replies. Nothing is sent anywhere else. Covers every device connected to this computer."
    >
      <SwitchRow
        title="Record how Pulse behaves"
        checked={recording.enabled}
        disabled={busy}
        switchTestId="recording-switch"
        onCheckedChange={(enabled) => void change({ method: "POST", body: JSON.stringify({ enabled }) })}
      />
      {recording.bytes > 0 ? (
        <Row
          title="Recorded so far"
          subtitle={recording.since === null ? undefined : `Since ${new Date(recording.since).toLocaleDateString([], { day: "numeric", month: "long" })}`}
          trailing={`${formatBytes(recording.bytes)} of ${formatBytes(recording.limitBytes)}`}
        />
      ) : null}
      {recording.bytes > 0 ? (
        <Row
          title="Delete recording"
          destructive
          disabled={busy}
          onClick={() => void change({ method: "DELETE" }, "Recording deleted")}
          testId="recording-delete"
        />
      ) : null}
    </RowGroup>
  );
}
