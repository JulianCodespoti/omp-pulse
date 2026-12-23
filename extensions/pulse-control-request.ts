// One request from the daemon: which methods exist, how it is checked, and how an answer or a refusal is put.
import { MAX_STRING_BYTES, type StateData } from "./pulse-control-types.ts";

const MAX_BODY_BYTES = 64 * 1024;
/** A prompt carries up to 8 images of <=5 MiB base64 each (daemon limits). */
const MAX_PROMPT_BODY_BYTES = 48 * 1024 * 1024;
/** An editor dialog's answer is a whole document; the daemon caps it at 256 KiB. */
const MAX_DIALOG_BODY_BYTES = 512 * 1024;
/** A message to a subagent; the phone and the daemon cap its text at 64 KiB. */
const MAX_AGENT_BODY_BYTES = 128 * 1024;

const CONTROL_METHODS = [
  "get_state",
  "get_available_commands",
  "get_prompt_config",
  "get_model_mention_choices",
  "get_session_controls",
  "set_cost_caps",
  "set_auto_compaction",
  "set_cache_warming",
  "session_command",
  "set_model",
  "set_model_speed",
  "set_fast_mode",
  "set_slow_mode",
  "set_thinking_level",
  "set_session_name",
  "set_todos",
  "set_steering_mode",
  "set_follow_up_mode",
  "set_interrupt_mode",
  "set_auto_retry",
  "abort_retry",
  "abort_branch_summary",
  "clear_context",
  "compact",
  "prompt",
  "abort",
  "resume",
  "abort_and_deliver_queue",
  "abort_and_restore_queue",
  "remove_queued_message",
  "promote_queued_message",
  "close_if_idle",
  "answer_dialog",
  "agent_command",
  "steer_subagent",
  "cancel_subagent",
  "get_subagents",
  "set_subagent_subscription",
  "execute_bash",
  "abort_bash",
  "tree_label",
  "tree_goto",
  "btw",
  "btw_cancel",
  "get_btw_history",
  "goal",
  "plan_mode",
  "export_html",
  "get_model_picker",
  "get_session_stats",
  "get_available_thinking_levels",
  "get_last_assistant_text",
  "get_messages",
  "get_messages_page",
] as const;
export type ControlMethod = (typeof CONTROL_METHODS)[number];

export interface ControlRequest {
  sessionPath: string;
  method: ControlMethod;
  params: Record<string, unknown>;
}

/** What a control method answers: its `{ok, ...}` envelope, serialised once. */
export interface ControlReply {
  /** 200 for an answer, 4xx for a refused request, 5xx for a failed one. */
  status: number;
  json: string;
}

interface BridgeErrorOptions {
  status?: number;
  code?: string;
  data?: StateData;
}

export class BridgeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly data: StateData | undefined;

  constructor(message: string, options: BridgeErrorOptions = {}) {
    super(message);
    this.name = "BridgeError";
    this.status = options.status ?? 400;
    this.code = options.code ?? "bad_request";
    this.data = options.data;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function boundedString(
  value: unknown,
  field: string,
  maxBytes = MAX_STRING_BYTES,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new BridgeError(`${field} must be a non-empty string`, {
      code: "invalid_request",
    });
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new BridgeError(`${field} is too large`, {
      status: 413,
      code: "request_too_large",
    });
  }
  return value;
}

export function jsonResponse(value: unknown, status = 200): ControlReply {
  return { status, json: JSON.stringify(value) };
}

export function errorResponse(error: unknown): ControlReply {
  if (error instanceof BridgeError) {
    const body: { ok: false; error: string; code: string; data?: StateData } = {
      ok: false,
      error: error.message,
      code: error.code,
    };
    if (error.data !== undefined) body.data = error.data;
    return jsonResponse(body, error.status);
  }
  return jsonResponse(
    {
      ok: false,
      error: "desktop control operation failed",
      code: "operation_failed",
    },
    500,
  );
}

/** Validate one `rpc` frame of `bytes` wire bytes into a control request. */
export function parseControlRequest(frame: Record<string, unknown>, bytes: number): ControlRequest {
  const sessionPath = boundedString(frame.sessionPath, "sessionPath");
  const name = boundedString(frame.method, "method");
  const method = CONTROL_METHODS.find((known) => known === name);
  if (method === undefined) {
    throw new BridgeError("unsupported desktop control method; reload the desktop-control extension to update it", {
      code: "unsupported_method",
      status: 404,
    });
  }
  // The frame ceiling is sized for image prompts; every other method keeps
  // the settings limit.
  const limit = method === "prompt"
    ? MAX_PROMPT_BODY_BYTES
    : method === "answer_dialog"
      ? MAX_DIALOG_BODY_BYTES
      : method === "agent_command" ? MAX_AGENT_BODY_BYTES : MAX_BODY_BYTES;
  if (bytes > limit) {
    throw new BridgeError("request body is too large", {
      status: 413,
      code: "request_too_large",
    });
  }
  const params = frame.params === undefined ? {} : frame.params;
  if (!isRecord(params)) {
    throw new BridgeError("params must be a JSON object", {
      code: "invalid_request",
    });
  }
  return { sessionPath, method, params };
}

function sensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, "");
  return (
    normalized === "headers" ||
    normalized === "apikey" ||
    normalized === "accesstoken" ||
    normalized === "refreshtoken" ||
    normalized === "authorization" ||
    normalized === "cookie" ||
    normalized === "credential" ||
    normalized === "credentials" ||
    normalized.includes("secret") ||
    normalized.includes("password") ||
    normalized.endsWith("token")
  );
}

function sanitizeBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (sensitiveKey(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return "[redacted]";
  }
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return value;
  if (typeof value === "string") return value;
  if (depth > 8) return "[truncated]";
  if (Array.isArray(value))
    return value.slice(0, 128).map((item) => sanitizeValue(item, depth + 1));
  if (!isRecord(value)) return undefined;

  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (sensitiveKey(key)) continue;
    output[key] =
      key === "baseUrl" && typeof nested === "string"
        ? sanitizeBaseUrl(nested)
        : sanitizeValue(nested, depth + 1);
  }
  return output;
}

export function sanitizeModel(model: unknown): unknown {
  if (!isRecord(model)) return null;
  return sanitizeValue(model);
}
