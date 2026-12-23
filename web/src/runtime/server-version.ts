import type { JsonObject } from "../domain/protocol";
import { isPhoneMode } from "../platform/local-mode";
import { setTelemetry } from "../platform/telemetry";
import { showBanner } from "../app/Notices";
import { RECEIPT_BINDING_CAPABILITY } from "./command-receipt";
import type { DaemonRequests } from "./daemon-requests";

export interface UpdateSafetyStatus {
  loadedReleaseId: string;
  serverReleaseId: string | null;
  protocolVersion: number;
  serverProtocolVersion: number | null;
  serverMinClientProtocolVersion: number | null;
  compatible: boolean;
  updateAvailable: boolean;
  pendingWork: boolean;
  pendingSessionPath: string | null;
}

export const CLIENT_PROTOCOL_VERSION: number = import.meta.env.VITE_PROTOCOL_VERSION;
export const LOADED_RELEASE_ID =
  typeof import.meta !== "undefined" &&
    typeof import.meta.env?.VITE_RELEASE_ID === "string" &&
    import.meta.env.VITE_RELEASE_ID.trim()
    ? import.meta.env.VITE_RELEASE_ID.trim()
    : "dev";

/**
 * Which release and protocol the computer runs, whether this app may send to
 * it, and the one banner that says when either has to be updated.
 */
export class ServerVersion {
  private readonly http: Pick<DaemonRequests, "request">;
  serverReleaseId: string | null = null;
  serverProtocolVersion: number | null = null;
  serverMinClientProtocolVersion: number | null = null;
  heartbeatAt: number | null = null;
  private updateBannerShown = false;

  constructor(http: Pick<DaemonRequests, "request">) {
    this.http = http;
  }

  /** The heartbeat of either socket. */
  heartbeat(raw: JsonObject): void {
    const served =
      typeof raw.v === "string"
        ? raw.v
        : typeof raw.releaseId === "string"
          ? raw.releaseId
          : "";
    const protocol =
      typeof raw.protocolVersion === "number"
        ? raw.protocolVersion
        : undefined;
    const minimum =
      typeof raw.minClientProtocolVersion === "number"
        ? raw.minClientProtocolVersion
        : undefined;
    this.heartbeatAt = Date.now();
    setTelemetry(raw.telemetry === true);
    this.checkHeartbeatVersion(served, protocol, minimum);
  }

  checkHeartbeatVersion(
    served: string,
    protocolVersion?: number,
    minClientProtocolVersion?: number,
  ): void {
    const trimmed = served.trim();
    if (trimmed) this.serverReleaseId = trimmed;
    this.serverProtocolVersion = protocolVersion ?? null;
    this.serverMinClientProtocolVersion = minClientProtocolVersion ?? null;
    // Two different faults share the banner. `min > CLIENT`: THIS app is older
    // than the computer allows, so the computer is fine and the app updates.
    // Anything else out of range (or no protocol fields at all): the computer
    // is older than this app. Telling someone to update their computer for the
    // first sent them to fix the wrong machine.
    const appTooOld = minClientProtocolVersion !== undefined && minClientProtocolVersion > CLIENT_PROTOCOL_VERSION;
    const computerTooOld = protocolVersion === undefined || minClientProtocolVersion === undefined || protocolVersion < CLIENT_PROTOCOL_VERSION;
    if (appTooOld && !isPhoneMode()) {
      this.updateBannerShown = true;
      showBanner("This app needs an update to keep sending safely.", "warn", {
        label: "Update",
        onClick: () => { window.dispatchEvent(new Event("app:update-now")); },
      });
      return;
    }
    if (appTooOld || computerTooOld) {
      this.updateBannerShown = true;
      showBanner(appTooOld
        ? "Update the Android app to keep sending safely."
        : "Update omp-pulse on your computer to keep sending safely.", "warn", {
        label: "Update guide",
        onClick: () => {
          window.open(appTooOld
            ? "https://github.com/JulianCodespoti/omp-pulse/blob/main/docs/user/phone-mode.md#getting-the-app-and-updates"
            : "https://github.com/JulianCodespoti/omp-pulse#on-your-computer", "_blank", "noopener,noreferrer");
        },
      });
      return;
    }
    if (trimmed && trimmed !== LOADED_RELEASE_ID && !this.updateBannerShown) {
      this.updateBannerShown = true;
      showBanner("A new version is ready.", "info", {
        // Applies the new build here and now; Settings › About calls the same function.
        label: "Update",
        onClick: () => { window.dispatchEvent(new Event("app:update-now")); },
      });
    }
  }

  /** `pendingSessionPath`: a chat with a message the computer may not have yet. */
  updateSafety(pendingSessionPath: string | null): UpdateSafetyStatus {
    return {
      loadedReleaseId: LOADED_RELEASE_ID,
      serverReleaseId: this.serverReleaseId,
      protocolVersion: CLIENT_PROTOCOL_VERSION,
      serverProtocolVersion: this.serverProtocolVersion,
      serverMinClientProtocolVersion: this.serverMinClientProtocolVersion,
      compatible:
        this.serverProtocolVersion !== null &&
        this.serverProtocolVersion >= CLIENT_PROTOCOL_VERSION &&
        this.serverMinClientProtocolVersion !== null &&
        this.serverMinClientProtocolVersion <= CLIENT_PROTOCOL_VERSION,
      updateAvailable: this.updateBannerShown,
      pendingWork: pendingSessionPath !== null,
      pendingSessionPath,
    };
  }

  async ensureReceiptProtocol(): Promise<void> {
    const data = await this.http.request<JsonObject>("/api/version");
    const protocolVersion =
      typeof data.protocolVersion === "number" ? data.protocolVersion : null;
    const minClientProtocolVersion =
      typeof data.minClientProtocolVersion === "number"
        ? data.minClientProtocolVersion
        : null;
    this.checkHeartbeatVersion(
      typeof data.releaseId === "string" ? data.releaseId : "",
      protocolVersion ?? undefined,
      minClientProtocolVersion ?? undefined,
    );
    if (
      protocolVersion === null ||
      minClientProtocolVersion === null ||
      protocolVersion < CLIENT_PROTOCOL_VERSION ||
      minClientProtocolVersion > CLIENT_PROTOCOL_VERSION ||
      !Array.isArray(data.capabilities) ||
      !data.capabilities.every(capability => typeof capability === "string") ||
      !data.capabilities.includes(RECEIPT_BINDING_CAPABILITY)
    ) {
      throw new Error("Daemon does not support command receipts safely");
    }
  }
}
