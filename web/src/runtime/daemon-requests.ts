import { readPairingToken } from "../platform/browser-storage";
import { isJsonObject } from "../domain/protocol";
import { ReceiptValidationError } from "./command-receipt";
import { fetchWithDeadline, readJsonResponse } from "./request";
import type { OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export interface DaemonRequestsOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  token: string;
  baseUrl: string;
}

/**
 * The computer's HTTP API with one pairing's credential, and what a refusal of
 * that credential means. A 401 marks the pairing rejected only while the
 * credential that got it is still the one in use.
 */
export class DaemonRequests {
  readonly token: string;
  readonly baseUrl: string;
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  /** Moves on when the pairing is repaired or the controller retired: an answer from before says nothing of now. */
  authenticationGeneration = 0;
  private rejectedGeneration: number | null = null;
  private pairingRepair = false;

  constructor({ store, chat, token, baseUrl }: DaemonRequestsOptions) {
    this.store = store;
    this.chat = chat;
    this.token = token;
    this.baseUrl = baseUrl;
  }

  beginPairingRepair(): () => void {
    this.pairingRepair = true;
    ++this.authenticationGeneration;
    this.rejectedGeneration = null;
    this.store.getState().setAuthRejected(false);
    return () => {
      this.pairingRepair = false;
      ++this.authenticationGeneration;
      this.rejectedGeneration = null;
    };
  }
  rejectedCurrentCredential(credential: string): boolean {
    return credential === this.token && this.rejectedGeneration === this.authenticationGeneration;
  }

  /** The controller is retired: whatever is still on its way speaks for nobody. */
  retire(): void {
    ++this.authenticationGeneration;
    this.rejectedGeneration = null;
  }

  async fetchAuthed(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const generation = this.authenticationGeneration;
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    if (init.body && !headers.has("Content-Type"))
      headers.set("Content-Type", "application/json");
    const response = await fetchWithDeadline(new URL(path, `${this.baseUrl}/`), {
      ...init,
      headers,
    });
    if (response.status === 401) {
      // A repair can save a replacement before this controller is torn down.
      // Neither that old credential nor a previous lifetime may reject it.
      if (!this.chat.disposed && !this.pairingRepair && generation === this.authenticationGeneration && readPairingToken() === this.token) {
        this.rejectedGeneration = generation;
        this.store.getState().setAuthRejected(true);
      }
      throw new Error("Authentication failed");
    }
    return response;
  }

  async failureDetail(response: Response): Promise<string> {
    try {
      const body: unknown = await response.json();
      if (isJsonObject(body) && typeof body.error === "string")
        return body.error;
    } catch {
      // Keep the status as the actionable error when the body is not JSON.
    }
    return `HTTP ${response.status}`;
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchAuthed(path, init);
    const body = await readJsonResponse(response);
    if (!response.ok) {
      const message = isJsonObject(body) && typeof body.error === "string" ? body.error : `HTTP ${response.status}`;
      throw Object.assign(new Error(message), { status: response.status, code: isJsonObject(body) ? body.code : undefined });
    }
    if (isJsonObject(body) && body.ok === false) {
      if (path === "/api/prompt" && ("receipt" in body || "receiptBinding" in body))
        throw new ReceiptValidationError();
      const message =
        typeof body.error === "string" ? body.error : "request failed";
      throw Object.assign(new Error(message), { status: response.status, code: body.code });
    }
    return body as T;
  }
}
