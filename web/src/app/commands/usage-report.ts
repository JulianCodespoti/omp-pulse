/**
 * omp's own `/usage` report: provider quota and rate-limit windows ("Claude 5
 * Hour", "Premium Requests — Monthly", ...). omp prints it as plain text (the
 * daemon returns it from POST /api/command), and has no structured RPC for it,
 * so it is parsed here for display. The text is long (every
 * provider lists its models first), which is why the phone draws the limit
 * windows as bars rather than dumping it.
 *
 * Shape, per provider (src: slash-commands/builtin-session.ts `/usage`):
 *
 *   Anthropic
 *     Models with usage data
 *       anthropic/claude-opus-5
 *   - Claude 5 Hour
 *     me@example.com (Org): 2.00% used (98.0% left)  ← in use by this session
 *     [░░░░░░░░░░░░░░░░░░░░░░░░] 2%
 *     resets in 4h
 *
 * Provider and limit rows we cannot parse stay visible beside the meters.
 * If there are no meters, the caller displays the original text instead.
 */
export interface UsageLimit {
  label: string;
  account: string;
  /** 0-100, from the bar line (omp rounds it) */
  percent: number;
  resets?: string;
  expires?: string;
  credits?: { used: number; remainingPercent?: number };
  notes?: string[];
  /** The account this session is currently billed to. */
  inUse: boolean;
}

export interface UsageProvider {
  name: string;
  limits: UsageLimit[];
  unparsedRows?: string[];
}

/** The provider-limits half of the Usage sheet: in flight, failed, or parsed (raw text kept as the fallback). */
export type UsageLimitsState = "loading" | { error: string; recoveryError?: unknown } | { providers: UsageProvider[]; raw: string };

export interface AccountLimits {
  account: string;
  inUse: boolean;
  limits: UsageLimit[];
}

/** A provider's windows grouped by account, in report order, so each account is named once. */
export function groupByAccount(provider: UsageProvider): AccountLimits[] {
  const groups: AccountLimits[] = [];
  for (const limit of provider.limits) {
    let group = groups.find((g) => g.account === limit.account);
    if (!group) groups.push((group = { account: limit.account, inUse: false, limits: [] }));
    group.limits.push(limit);
    group.inUse ||= limit.inUse;
  }
  return groups;
}

/** Only the account and amount line has a used counter; do not mistake a charge note for one. */
const ACCOUNT_AMOUNT = /^(.+?):\s+(\d+(?:\.\d+)?)(%| [\w-]+) used(?: \((\d+(?:\.\d+)?)% left\))?(?:\s+← in use by this session)?$/;

/**
 * No provider reported a limit. omp then prints this conversation's own token
 * counters instead, which the sheet already shows in full: drawn as limits they
 * read "Provider limits: Input tokens: 0 ... couldn't read its layout" to
 * everyone on a plain API key.
 */
export function reportsNoLimits(text: string): boolean {
  return /^\s*(?:```\w*\s*)?(?:Usage\n)?Input tokens: /.test(text);
}

export function parseUsageReport(text: string): UsageProvider[] {
  const providers: UsageProvider[] = [];
  let provider: UsageProvider | null = null;
  let windowLabel: string | null = null;
  let windowRows: string[] = [];

  const flush = (): void => {
    if (!provider || windowLabel === null) return;
    const limit = parseLimit(windowLabel, windowRows);
    if (limit) provider.limits.push(limit);
    else (provider.unparsedRows ??= []).push(`- ${windowLabel}`, ...windowRows);
    windowLabel = null;
    windowRows = [];
  };

  let readingModels = false;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (!line || line.startsWith("```")) continue;
    if (!/^\s/.test(line) && !line.startsWith("-")) {
      flush();
      readingModels = false;
      if (/^Usage\b/.test(line)) { provider = null; continue; }
      provider = { name: line, limits: [] };
      providers.push(provider);
    } else if (line.startsWith("- ")) {
      flush();
      readingModels = false;
      windowLabel = line.slice(2).trim();
    } else if (windowLabel !== null) {
      windowRows.push(line.trim());
    } else if (provider && line === "  Models with usage data") {
      // Model selectors are available in the picker; keep the limits report
      // about quota rather than repeating every model the account can use.
      readingModels = true;
    } else if (provider && !(readingModels && line.startsWith("    "))) {
      readingModels = false;
      (provider.unparsedRows ??= []).push(line.trim());
    }
  }
  flush();
  if (!providers.some((p) => p.limits.length > 0)) return [];
  return providers.filter((p) => p.limits.length > 0 || p.unparsedRows?.length);
}

function parseLimit(label: string, rows: readonly string[]): UsageLimit | null {
  const limit: Partial<UsageLimit> = { label, account: "", inUse: false };
  for (const line of rows) {
    const bar = /^\[.*\]\s*(\d+(?:\.\d+)?)%$/.exec(line);
    const period = /^(resets|expires) in (.+)$/.exec(line);
    const account = ACCOUNT_AMOUNT.exec(line);
    if (bar) {
      limit.percent = Math.min(100, Number(bar[1]));
    } else if (period?.[2]) {
      if (period[1] === "expires") limit.expires = period[2];
      else limit.resets = period[2];
    } else if (account?.[1]) {
      limit.account = account[1].replace(/\s+·\s+plan:.*$/, "").trim();
      limit.inUse = line.endsWith("← in use by this session");
      if (account[3] === " credits" || account[3] === " credit") {
        limit.credits = {
          used: Number(account[2]),
          ...(account[4] ? { remainingPercent: Number(account[4]) } : {}),
        };
      }
    } else {
      (limit.notes ??= []).push(line);
    }
  }
  return typeof limit.percent === "number" && label
    ? { ...limit, label, percent: limit.percent, account: limit.account ?? "", inUse: limit.inUse === true }
    : null;
}
