import { useCallback, useEffect, useMemo, useState, type JSX } from "react";
import {
  ActivityIcon,
  ArrowLeftRightIcon,
  BellIcon,
  ClockIcon,
  CloudIcon,
  DatabaseIcon,
  DownloadIcon,
  EyeIcon,
  HeartPulseIcon,
  InboxIcon,
  KeyRoundIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  RouteIcon,
  SendIcon,
  SquareTerminalIcon,
  TextCursorIcon,
  WifiIcon,
  WrenchIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";

import { IconAction } from "./ui/IconAction";
import { Notice } from "./ui/Notice";
import { ProviderLogo } from "./ui/ProviderLogo";
import { Row, RowGroup } from "./ui/Row";
import { StatusDot } from "./ui/Status";
import { humanizeDaemonError } from "./ui/OwnedBySession";
import { streamSmoothness } from "@/domain/stream-pacing";
import type { OmpSessionSummary } from "@/domain/protocol";
import { readPairingToken } from "@/platform/browser-storage";
import { saveBlob } from "@/platform/native-shell";
import { DaemonApi } from "@/runtime/rpc-client";
import type { CommandReceiptState } from "@/runtime/api-types";
import { deliveryFailed } from "@/runtime/receipt-outcome";
import type {
  ClientDiagnostics,
  OmpSessionController,
} from "@/runtime/omp-session-controller";
import { showToast } from "./Notices";
import { RecordingSettings } from "./RecordingSettings";

interface HealthSnapshot {
  observedAt: number;
  releaseId: string;
  protocolVersion: number;
  minClientProtocolVersion: number;
  credentials: {
    environmentKeys: string[];
    brokerEnvironmentConfigured: boolean;
    effectiveSource: string | null;
  };
  session: null | {
    controlRoute: string;
    childRunning: boolean;
    receipts: {
      commandIdHash: string;
      state: string;
      updatedAt: number;
      code?: string;
    }[];
  };
}

function ageLabel(timestamp: number | null | undefined, now: number): string | null {
  if (!timestamp) return null;
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  return seconds < 60
    ? `${seconds}s ago`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m ago`
      : `${Math.floor(seconds / 3600)}h ago`;
}

interface HealthSelection {
  selected: OmpSessionSummary | undefined;
  sessionPath: string | null;
  sessionOpen: boolean;
  connection: string;
  sessionsUpdatedAt: number | null;
  queuedCount: number;
  cachedAt: number | null;
  model: string | null;
  provider: string | null;
}

// Retain only diagnostic facts, not a store snapshot that pins an old transcript.
function captureSelection(controller: OmpSessionController): HealthSelection {
  const state = controller.getStore().getState();
  const selected = state.sessions.find(
    (session) => session.path === state.sessionPath,
  );
  return {
    selected,
    sessionPath: state.sessionPath,
    sessionOpen: state.sessionPath !== null,
    connection: state.connection,
    sessionsUpdatedAt: state.sessionsUpdatedAt,
    queuedCount: state.queuedCount,
    cachedAt: state.staleHistory?.savedAt ?? null,
    model: state.sessionModel?.model ?? selected?.model ?? null,
    provider: state.sessionModel?.provider ?? null,
  };
}

/**
 * One read of the computer's health plus this phone's own connection facts.
 * Diagnostics and Technical details each hold one; the read is cheap and
 * never spawns an agent (src/server/http.rs `health`).
 */
function useHealth(controller: OmpSessionController) {
  const api = useMemo(() => new DaemonApi(readPairingToken()), []);
  const [server, setServer] = useState<HealthSnapshot | null>(null);
  const [sample, setSample] = useState(() => captureSelection(controller));
  const [sampleAt, setSampleAt] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [client, setClient] = useState<ClientDiagnostics | null>(null);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setBusy(true);
      setError(null);
      setSample(captureSelection(controller));
      setSampleAt(Date.now());
      try {
        const session = controller.getStore().getState().sessionPath;
        const query = session ? `?${new URLSearchParams({ session })}` : "";
        const deadline = AbortSignal.timeout(10_000);
        const health = await api.fetchJson<HealthSnapshot>(`/api/health${query}`, {
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        if (signal?.aborted) return;
        setServer(health);
      } catch (cause) {
        if (signal?.aborted) return;
        setServer(null);
        setError(humanizeDaemonError(cause));
      } finally {
        if (!signal?.aborted) {
          setClient(controller.getDiagnostics());
          setBusy(false);
        }
      }
    },
    [api, controller],
  );

  useEffect(() => {
    const abort = new AbortController();
    void refresh(abort.signal);
    return () => abort.abort();
  }, [refresh]);

  return { server, sample, sampleAt, busy, error, client, refresh };
}

/**
 * Diagnostics in plain words: is the computer reachable, how fresh is what
 * this phone shows, is anything waiting to send. The mechanism behind each
 * answer is one row deeper, under Technical details.
 */
export function HealthPanel({
  controller,
  notifications,
  onNotifications,
  onTechnicalDetails,
  onOpenSession,
}: {
  controller: OmpSessionController;
  /** Notification state as Settings already words it ("On", "Off", …). */
  notifications: string;
  /** Opens the Notifications page: the one place that state is changed. */
  onNotifications: () => void;
  onTechnicalDetails: () => void;
  onOpenSession: (path: string) => void;
}): JSX.Element {
  const { server, sample, sampleAt, busy, error, client, refresh } = useHealth(controller);
  const latestProblem = server?.session?.receipts.findLast(
    (receipt) => receipt.state === "uncertain" ||
      deliveryFailed({ state: receipt.state as CommandReceiptState, code: receipt.code }),
  );
  const connection: { tone: "success" | "warning" | "danger" | null; text: string } =
    error
      ? { tone: "danger", text: "Can\u2019t reach" }
      : busy && !server
        ? { tone: null, text: "Checking\u2026" }
        : sample.sessionOpen && sample.connection !== "open"
          ? { tone: "warning", text: "Reconnecting\u2026" }
          : { tone: "success", text: "Connected" };
  const lastUpdate = ageLabel(
    Math.max(client?.lastFrameAt ?? 0, client?.heartbeatAt ?? 0, sample.sessionsUpdatedAt ?? 0),
    sampleAt,
  );
  const releaseId = import.meta.env.VITE_RELEASE_ID || "dev";

  async function downloadSnapshot() {
    const snapshot = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      clientReleaseId: releaseId,
      client,
      server,
    };
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], {
      type: "application/json",
    });
    const name = `pulse-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    try {
      const saved = await saveBlob(blob, name);
      if (saved) showToast("Diagnostics downloaded", "success");
    } catch {
      showToast("Couldn’t save diagnostics.", "error");
    }
  }

  return (
    <section
      className="flex min-w-0 flex-col gap-6"
      aria-label="Diagnostics"
      data-testid="connection-health"
    >
      {error ? (
        <Notice tone="danger" action={{ label: "Retry", onClick: () => void refresh() }}>
          {error}
        </Notice>
      ) : latestProblem ? (
        <Notice tone="warning" action={sample.sessionPath ? {
          label: "View message",
          onClick: () => { if (sample.sessionPath) onOpenSession(sample.sessionPath); },
        } : undefined}>
          {latestProblem.state === "uncertain"
            ? "Delivery of your last message is unconfirmed."
            : "Your last message didn\u2019t go through."}
        </Notice>
      ) : null}
      <RowGroup>
        <Row
          leading={<WifiIcon />}
          title="Connection"
          trailing={
            <span className="flex items-center gap-2" role="status">
              {connection.tone ? <StatusDot tone={connection.tone} /> : null}
              {connection.text}
              {/* One retry control: on error the Notice above owns it. */}
              {error ? null : (
                <IconAction
                  Icon={RefreshCwIcon}
                  label="Check again"
                  className={cn("-my-1.5 -mr-1.5", busy && "[&_svg]:animate-spin")}
                  disabled={busy}
                  onClick={() => void refresh()}
                />
              )}
            </span>
          }
        />
        <Row leading={<ClockIcon />} title="Last update" trailing={lastUpdate ?? "Not yet"} />
        <Row
          leading={<SendIcon />}
          title="Waiting to send"
          trailing={sample.queuedCount === 0 ? "None" : String(sample.queuedCount)}
        />
        <Row leading={<BellIcon />} title="Notifications" trailing={notifications} chevron onClick={onNotifications} testId="diagnostics-notifications" />
      </RowGroup>
      <RecordingSettings />
      <RowGroup footer="Without messages, attachments, credentials or folder names.">
        <Row
          leading={<WrenchIcon />}
          title="Technical details"
          chevron
          onClick={onTechnicalDetails}
          testId="diagnostics-technical"
        />
        <Row
          leading={<DownloadIcon />}
          title="Download diagnostics"
          onClick={!client || busy ? undefined : downloadSnapshot}
          disabled={!client || busy}
        />
      </RowGroup>
    </section>
  );
}

const ROUTE_LABEL: Record<string, string> = {
  "desktop-link": "Desktop omp link",
  "daemon-child": "Agent run by omp-pulse",
  unestablished: "Chosen when sending",
};

/**
 * The mechanism behind Diagnostics: socket timings, the control route,
 * activity evidence, credential overrides and recent command receipts. This
 * is the one place those words are allowed.
 */
export function HealthDetails({ controller }: { controller: OmpSessionController }): JSX.Element {
  const { server, sample, sampleAt, busy, error, client, refresh } = useHealth(controller);
  const selected = sample.selected;
  const route = server?.session?.controlRoute;
  const rows: { label: string; icon: JSX.Element; value: string | null }[] = [
    { label: "Chat stream", icon: <MessageSquareIcon />, value: sample.sessionOpen ? sample.connection : "No chat open" },
    { label: "Chat list refreshed", icon: <RefreshCwIcon />, value: ageLabel(sample.sessionsUpdatedAt, sampleAt) },
    {
      icon: <RouteIcon />,
      label: "Control route",
      value: server
        ? route
          ? (ROUTE_LABEL[route] ?? route)
          : "No chat open"
        : busy
          ? "Checking\u2026"
          : null,
    },
    { label: "Last received frame", icon: <InboxIcon />, value: ageLabel(client?.lastFrameAt, sampleAt) },
    { label: "Socket heartbeat", icon: <HeartPulseIcon />, value: ageLabel(client?.heartbeatAt, sampleAt) },
    {
      icon: <ActivityIcon />,
      label: "Activity evidence",
      value: selected?.activitySource
        ? `${selected.activitySource}${selected.activityStale ? " · stale" : ""}`
        : null,
    },
    { label: "Activity observed", icon: <EyeIcon />, value: ageLabel(selected?.activityObservedAt, sampleAt) },
    {
      label: "Model",
      icon: <ProviderLogo model={sample.model ?? undefined} provider={sample.provider ?? undefined} className="size-[22px]" />,
      value: sample.model,
    },
    { label: "Provider", icon: <CloudIcon />, value: sample.provider },
    {
      icon: <TextCursorIcon />,
      label: "Reply streaming",
      value: (() => {
        const smooth = streamSmoothness();
        return smooth
          ? `Smooth · ${smooth.medianLagMs} ms behind · gaps ≤ ${smooth.p95GapMs} ms (p95) · ≤ ${smooth.maxChars} chars per paint`
          : null;
      })(),
    },
    { label: "Outbox", icon: <SendIcon />, value: `${sample.queuedCount} command${sample.queuedCount === 1 ? "" : "s"}` },
    {
      icon: <DatabaseIcon />,
      label: "Cached chat",
      value: sample.cachedAt !== null ? `Offline copy · ${ageLabel(sample.cachedAt, sampleAt) ?? "saved"}` : "None",
    },
    { label: "Credential source", icon: <KeyRoundIcon />, value: server?.credentials.effectiveSource ?? null },
    {
      icon: <ArrowLeftRightIcon />,
      label: "Protocol",
      value: client
        ? `${client.protocolVersion}${client.serverProtocolVersion !== null ? ` · computer ${client.serverProtocolVersion}` : ""}`
        : null,
    },
  ];
  const observed = rows.filter((row) => row.value !== null);
  const missing = rows.filter((row) => row.value === null).map((row) => row.label);

  return (
    <section className="flex min-w-0 flex-col gap-6" aria-label="Technical details" data-testid="diagnostics-details">
      {error ? (
        <Notice tone="danger" action={{ label: "Retry", onClick: () => void refresh() }}>
          {error}
        </Notice>
      ) : null}
      <RowGroup
        footer={
          missing.length
            ? `Not seen yet: ${missing.join(", ").toLowerCase()}`
            : undefined
        }
      >
        {observed.map((row) => (
          <Row
            key={row.label}
            leading={row.icon}
            title={row.label}
            trailing={<span className="block break-words first-letter:uppercase">{row.value}</span>}
          />
        ))}
      </RowGroup>
      {server?.session?.receipts.length ? (
        <RowGroup title="Recent commands">
          {server.session.receipts.slice(-4).map((receipt) => (
            <Row
              key={receipt.commandIdHash}
              leading={<SquareTerminalIcon />}
              title={
                <code className="block truncate font-mono text-code">
                  {receipt.commandIdHash.slice(0, 12)}
                </code>
              }
              subtitle={`${ageLabel(receipt.updatedAt, sampleAt) ?? ""}${receipt.code ? ` · ${receipt.code}` : ""}` || undefined}
              trailing={<span className="first-letter:uppercase">{receipt.state}</span>}
            />
          ))}
        </RowGroup>
      ) : null}
      {server?.credentials.environmentKeys.length ? (
        <RowGroup
          title="Credential overrides"
          footer={
            <>
              Set on the computer, ahead of your sign-ins.
              {server.credentials.brokerEnvironmentConfigured
                ? " It also signs in through a sign-in service."
                : ""}
            </>
          }
        >
          {server.credentials.environmentKeys.map((key) => (
            <Row
              key={key}
              leading={<KeyRoundIcon />}
              title={
                // Wrap at underscores only; a key never splits mid-word.
                <code className="font-mono text-code">
                  {key.split("_").map((part, i) => (
                    <span key={i}>
                      {i ? <>_<wbr /></> : null}
                      {part}
                    </span>
                  ))}
                </code>
              }
            />
          ))}
        </RowGroup>
      ) : server?.credentials.brokerEnvironmentConfigured ? (
        <p className="px-4 text-note text-tertiary">
          Your computer signs in to model providers through a sign-in service.
        </p>
      ) : null}
    </section>
  );
}
