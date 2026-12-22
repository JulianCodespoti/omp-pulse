const LEGACY_KEY = "omp-bash-history";
const LIMIT = 20;

// Unscoped history has no provable owner. Never import it into a pairing.
function historyKey(namespace: string): string {
  return namespace === "anonymous" ? LEGACY_KEY : `${LEGACY_KEY}:${namespace}`;
}

export function readTerminalHistory(namespace: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(historyKey(namespace)) ?? "[]");
    return Array.isArray(value) ? value.filter((s): s is string => typeof s === "string").slice(0, LIMIT) : [];
  } catch {
    return [];
  }
}

export function rememberCommand(namespace: string, command: string): string[] {
  const next = [command, ...readTerminalHistory(namespace).filter(c => c !== command)].slice(0, LIMIT);
  try {
    localStorage.setItem(historyKey(namespace), JSON.stringify(next));
  } catch {
    // Private browsing and quota limits must not turn a successful run into a failure.
  }
  return next;
}

export function clearTerminalHistory(namespace: string): void {
  for (const key of new Set([historyKey(namespace), LEGACY_KEY])) {
    localStorage.removeItem(key);
    if (localStorage.getItem(key) !== null) throw new Error("Could not clear command history.");
  }
}
