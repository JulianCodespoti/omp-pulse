import type { ModelInfo } from "./api-types";
import { CATALOGUE_READ_TIMEOUT_MS } from "./request";
import { conditionalFetchJson, type FetchOutcome } from "./resource-cache";
import type { DaemonApi } from "./rpc-client";

export type OmpScope = "global" | "project";
export type OmpSource = "default" | OmpScope;
export type OmpJson = null | boolean | number | string | OmpJson[] | { [key: string]: OmpJson };

export interface OmpSettingSchema {
  type: "boolean" | "number" | "string" | "enum" | "string[]" | "record";
  enum?: string[];
  min?: number;
  max?: number;
  unit?: string;
  label: string;
  description: string;
  tab?: string;
  group?: string;
  projectScope: boolean;
}

export interface OmpSetting {
  key: string;
  value: OmpJson;
  source: OmpSource;
  schema: OmpSettingSchema;
}

export type OmpConfigWrite = { key: string; scope: OmpScope; cwd?: string } & (
  | { value: OmpJson; reset?: never }
  | { reset: true; value?: never }
);

export interface OmpAgent {
  name: string;
  description: string;
  source: "bundled" | "user" | "project" | "plugin";
  definitionModel?: string;
  definitionThinking?: string;
  override?: { model?: string; thinking?: string; source: OmpScope };
  disabled: boolean;
  disabledSource?: OmpScope;
  projectScope: boolean;
}

export interface OmpRole {
  role: string;
  label: string;
  model?: string;
  source: OmpSource;
  projectScope: boolean;
}

export interface OmpAgentWrite {
  name: string;
  model?: string | null;
  thinking?: string | null;
  disabled?: boolean;
  scope: OmpScope;
  cwd?: string;
}

export interface OmpRoleWrite {
  role: string;
  model: string | null;
  scope: OmpScope;
  cwd?: string;
}

export interface OmpPlugin {
  name: string;
  version?: string;
  description?: string;
  enabled: boolean;
  scope: "user" | "project";
  features?: { name: string; enabled: boolean }[];
}

export interface OmpPluginWrite {
  name: string;
  enabled: boolean;
  scope: OmpPlugin["scope"];
  feature?: string;
  cwd?: string;
}

export interface OmpSkill {
  name: string;
  description?: string;
  source: string;
  enabled: boolean;
  removable?: boolean;
}

export interface OmpSkillDetail extends OmpSkill {
  content: string;
  truncated: boolean;
}

export interface OmpSkillWrite {
  name: string;
  enabled: boolean;
  scope: OmpScope;
  cwd?: string;
}

export interface OmpJob {
  id: string;
  label: string;
  kind: string;
  state: string;
  startedAt?: number;
  command?: string;
  scope?: string;
}

export interface OmpJobWrite {
  id: string;
  action: "stop" | "kill" | "restart";
  cwd?: string;
}

export interface OmpMcpServer {
  name: string;
  enabled: boolean;
  status: string;
  transport?: string;
  toolCount?: number;
  error?: string;
  scope?: string;
}

export type OmpMcpWrite = { sessionPath: string } & (
  | { action: "reload"; name?: never }
  | { action: "enable" | "disable" | "test" | "reauth"; name: string }
);

type OmpOk = { ok: true };

function endpoint(resource: string, params?: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined) query.set(key, value);
  }
  return `/api/omp/${resource}${query.size ? `?${query}` : ""}`;
}

function write<T extends OmpOk>(api: DaemonApi, resource: string, body: object): Promise<T> {
  return api.fetchJson<T>(endpoint(resource), { method: "POST", body: JSON.stringify(body) });
}

export function listOmpConfig(api: DaemonApi, cwd?: string, signal?: AbortSignal) {
  return api.fetchJson<OmpOk & { settings: OmpSetting[] }>(endpoint("config", { cwd }), { signal: signal ?? null });
}

export function writeOmpConfig(api: DaemonApi, body: OmpConfigWrite) {
  return write<OmpOk & { setting: OmpSetting }>(api, "config", body);
}

export function listOmpAgents(api: DaemonApi, cwd?: string, signal?: AbortSignal) {
  return api.fetchJson<OmpOk & { agents: OmpAgent[]; roles: OmpRole[] }>(endpoint("agents", { cwd }), { signal: signal ?? null });
}

export function writeOmpAgent(api: DaemonApi, body: OmpAgentWrite) {
  return write<OmpOk>(api, "agents", body);
}

export function writeOmpRole(api: DaemonApi, body: OmpRoleWrite) {
  return write<OmpOk>(api, "roles", body);
}

export function listOmpPlugins(api: DaemonApi, cwd?: string, signal?: AbortSignal) {
  return api.fetchJson<OmpOk & { plugins: OmpPlugin[] }>(endpoint("plugins", { cwd }), { signal: signal ?? null });
}

export function writeOmpPlugin(api: DaemonApi, body: OmpPluginWrite) {
  return write<OmpOk>(api, "plugins", body);
}

export function listOmpSkills(api: DaemonApi, cwd?: string, signal?: AbortSignal) {
  return api.fetchJson<OmpOk & { skills: OmpSkill[] }>(endpoint("skills", { cwd }), { signal: signal ?? null });
}

export function readOmpSkill(api: DaemonApi, name: string, cwd?: string, signal?: AbortSignal) {
  return api.fetchJson<OmpOk & { skill: OmpSkillDetail }>(endpoint("skills/content", { name, cwd }), { signal: signal ?? null });
}

export function writeOmpSkill(api: DaemonApi, body: OmpSkillWrite) {
  return write<OmpOk>(api, "skills", body);
}

export function deleteOmpSkill(api: DaemonApi, body: { name: string; cwd?: string }) {
  return api.fetchJson<OmpOk>(endpoint("skills"), { method: "DELETE", body: JSON.stringify(body) });
}

export function listOmpJobs(api: DaemonApi, cwd?: string, all = false, signal?: AbortSignal) {
  return api.fetchJson<OmpOk & { jobs: OmpJob[] }>(endpoint("jobs", { cwd, all: all ? "1" : "0" }), { signal: signal ?? null });
}

export function readOmpJobLogs(api: DaemonApi, id: string, cwd?: string, lines = 200, signal?: AbortSignal) {
  return api.fetchJson<OmpOk & { lines: string[] }>(endpoint("jobs/logs", { id, cwd, lines: String(lines) }), { signal: signal ?? null });
}

export function writeOmpJob(api: DaemonApi, body: OmpJobWrite) {
  return write<OmpOk>(api, "jobs", body);
}

export function listOmpMcp(api: DaemonApi, sessionPath: string, signal?: AbortSignal) {
  return api.fetchJson<OmpOk & { servers: OmpMcpServer[] }>(endpoint("mcp", { sessionPath }), { signal: signal ?? null }, CATALOGUE_READ_TIMEOUT_MS);
}

export function writeOmpMcp(api: DaemonApi, body: OmpMcpWrite) {
  return write<OmpOk & { output: string }>(api, "mcp", body);
}

export function listModels(api: DaemonApi, { cwd, signal }: { cwd?: string; signal?: AbortSignal } = {}) {
  return api.fetchJson<OmpOk & { models: ModelInfo[] }>(endpoint("models", { cwd }), { signal: signal ?? null }, CATALOGUE_READ_TIMEOUT_MS);
}

export function fetchOmpConfigConditional(
  api: DaemonApi,
  cwd?: string,
  signal?: AbortSignal,
  etag?: string,
): Promise<FetchOutcome<OmpOk & { settings: OmpSetting[] }>> {
  return conditionalFetchJson(api, endpoint("config", { cwd }), { signal, etag });
}

export function fetchOmpAgentsConditional(
  api: DaemonApi,
  cwd?: string,
  signal?: AbortSignal,
  etag?: string,
): Promise<FetchOutcome<OmpOk & { agents: OmpAgent[]; roles: OmpRole[] }>> {
  return conditionalFetchJson(api, endpoint("agents", { cwd }), { signal, etag });
}

export function fetchOmpPluginsConditional(
  api: DaemonApi,
  cwd?: string,
  signal?: AbortSignal,
  etag?: string,
): Promise<FetchOutcome<OmpOk & { plugins: OmpPlugin[] }>> {
  return conditionalFetchJson(api, endpoint("plugins", { cwd }), { signal, etag });
}

export function fetchOmpSkillsConditional(
  api: DaemonApi,
  cwd?: string,
  signal?: AbortSignal,
  etag?: string,
): Promise<FetchOutcome<OmpOk & { skills: OmpSkill[] }>> {
  return conditionalFetchJson(api, endpoint("skills", { cwd }), { signal, etag });
}

export function fetchOmpSkillDetailConditional(
  api: DaemonApi,
  name: string,
  cwd?: string,
  signal?: AbortSignal,
  etag?: string,
): Promise<FetchOutcome<OmpOk & { skill: OmpSkillDetail }>> {
  return conditionalFetchJson(api, endpoint("skills/content", { name, cwd }), { signal, etag });
}

export function fetchModelsConditional(
  api: DaemonApi,
  { cwd, signal, etag }: { cwd?: string; signal?: AbortSignal; etag?: string } = {},
): Promise<FetchOutcome<OmpOk & { models: ModelInfo[] }>> {
  return conditionalFetchJson(api, endpoint("models", { cwd }), {
    signal,
    etag,
    readTimeoutMs: CATALOGUE_READ_TIMEOUT_MS,
  });
}
