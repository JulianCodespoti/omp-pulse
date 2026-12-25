import { CircleDotIcon, HardDriveIcon, Trash2Icon } from "lucide-react";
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
      testId="recording"
      footer="Timings, errors, taps and model searches from every connected device, kept on your computer so an agent there can find what went wrong. Never your messages or replies."
    >
      <SwitchRow
        leading={<CircleDotIcon />}
        title="Record problems"
        checked={recording.enabled}
        disabled={busy}
        switchTestId="recording-switch"
        onCheckedChange={(enabled) => void change({ method: "POST", body: JSON.stringify({ enabled }) })}
      />
      {recording.bytes > 0 ? (
        <Row
          leading={<HardDriveIcon />}
          title="Recorded"
          subtitle={recording.since === null ? undefined : `Since ${new Date(recording.since).toLocaleDateString([], { day: "numeric", month: "short" })}`}
          trailing={<span className="whitespace-nowrap">{formatBytes(recording.bytes)}</span>}
        />
      ) : null}
      {recording.bytes > 0 ? (
        <Row
          leading={<Trash2Icon />}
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
