/** The part of omp's model registry this module drives; absent methods are skipped. */
export type ModelRegistryRefresh = {
  refresh?: (strategy: "online-if-uncached", options: { keepSuppressedSelectors: boolean }) => Promise<void>;
  refreshProvider?: (provider: string) => Promise<void>;
};

/** A picker asks again on every keystroke; one look a minute is enough. */
const RECHECK_MS = 60_000;
/** Below the daemon's 6 s limit on a linked omp's answer. A full online read takes about 2 s. */
const MAX_WAIT_MS = 4_000;

const checks = new WeakMap<ModelRegistryRefresh, { at: number; running: Promise<void> }>();

function bounded(work: Promise<void>): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, MAX_WAIT_MS);
  return Promise.race([work, promise]).finally(() => clearTimeout(timer));
}

/**
 * Bring a running omp's model list up to date before a phone reads it.
 *
 * omp loads the list at startup and re-reads it only when its own terminal
 * picker opens; its RPC picker does not. An omp left open overnight therefore
 * never offered a model released since, while every newly started omp did, and
 * choosing it from the phone failed. "online-if-uncached" is the terminal
 * picker's own strategy: it reads omp's shared cache, and the network only
 * once that has expired. A slow or failed read leaves the list as it was.
 */
export function refreshModels(registry: ModelRegistryRefresh | undefined): Promise<void> {
  if (typeof registry?.refresh !== "function") return Promise.resolve();
  const last = checks.get(registry);
  if (last && Date.now() - last.at < RECHECK_MS) return bounded(last.running);
  const running = registry.refresh("online-if-uncached", { keepSuppressedSelectors: true }).catch(() => undefined);
  checks.set(registry, { at: Date.now(), running });
  return bounded(running);
}

/** Ask one provider for its models now: the phone chose one this omp has not heard of. */
export function refreshProviderModels(registry: ModelRegistryRefresh | undefined, provider: string): Promise<void> {
  if (typeof registry?.refreshProvider !== "function") return Promise.resolve();
  return bounded(registry.refreshProvider(provider).catch(() => undefined));
}
