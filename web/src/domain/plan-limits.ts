/**
 * Plan limits of every signed-in account (`GET /api/omp/usage`, from
 * `omp usage`; src/omp/admin/usage.rs): "Claude 5 Hour", "AI Credits", ...
 */
export interface PlanLimit {
  label: string;
  /** What the limit runs over, for a label that does not say ("Monthly"). */
  window?: string;
  /** 0-100 */
  percent: number;
  /** For a limit counted in something other than percent. */
  amount?: { used: number; limit?: number; unit: string };
  /** When it starts again, or ends for good (`expires`). Epoch ms. */
  endsAt?: number;
  expires: boolean;
  notes: string[];
}

export interface Plan {
  provider: string;
  account?: string;
  limits: PlanLimit[];
  notes: string[];
  /** Limit resets the account has been given and not spent. */
  savedResets?: { count: number; expiresAt?: string };
}

/** The plan-limits half of the Usage sheet. */
export type PlanLimitsState = "loading" | { error: string; recoveryError?: unknown } | { plans: Plan[] };

/** Plans under one heading per provider, in the order omp gave them. */
export function plansByProvider(plans: readonly Plan[]): [provider: string, plans: Plan[]][] {
  const groups = new Map<string, Plan[]>();
  for (const plan of plans) {
    const group = groups.get(plan.provider);
    if (group) group.push(plan);
    else groups.set(plan.provider, [plan]);
  }
  return [...groups];
}

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/** "4h 31m", "3d 4h", "12m". Null once it has passed. */
export function timeLeft(until: number, now: number): string | null {
  const left = until - now;
  if (!(left > 0)) return null;
  const pair = (big: number, bigUnit: string, small: number, smallUnit: string) => (small ? `${big}${bigUnit} ${small}${smallUnit}` : `${big}${bigUnit}`);
  if (left >= DAY) return pair(Math.floor(left / DAY), "d", Math.floor((left % DAY) / HOUR), "h");
  if (left >= HOUR) return pair(Math.floor(left / HOUR), "h", Math.floor((left % HOUR) / MINUTE), "m");
  return `${Math.max(1, Math.floor(left / MINUTE))}m`;
}

/** "Claude 5 Hour" says its window already; "AI Credits" runs monthly and does not. */
export function limitTitle({ label, window }: PlanLimit): string {
  return window && !label.toLowerCase().includes(window.toLowerCase()) ? `${label}, ${window.toLowerCase()}` : label;
}

/** "9,761 of 50,000 credits used" */
export function amountText({ used, limit, unit }: NonNullable<PlanLimit["amount"]>): string {
  const number = (value: number) => value.toLocaleString("en-GB", { maximumFractionDigits: 2 });
  return `${number(used)}${limit === undefined ? "" : ` of ${number(limit)}`} ${unit} used`;
}
