import { useEffect, useState, useSyncExternalStore } from "react";
import type { JSX } from "react";
import { ArrowUpIcon, CheckIcon, ExternalLinkIcon, KeyRoundIcon, PlusIcon, SearchIcon } from "lucide-react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

import { readPairingToken } from "../platform/browser-storage";
import { parseProviders, type OmpLocalBridge } from "../platform/local-mode";
import { peekResource, resourceKeys, seedResource } from "../runtime/resource-cache";
import type { DaemonApi, ProviderLoginState } from "../runtime/rpc-client";
import { startVisibleInterval } from "../runtime/visible-interval";
import { BecomeAdmin } from "./device-roles";
import { CopyButton } from "./parts/CopyButton";
import { providerLabel } from "./sessions/ModelPicker";
import { EmptyState } from "./ui/EmptyState";
import { Notice, NoticeDetails } from "./ui/Notice";
import { humanizeDaemonError } from "./ui/OwnedBySession";
import { ProviderLogo } from "./ui/ProviderLogo";
import { Row, RowGroup, RowSkeleton } from "./ui/Row";
import { BottomSheet, SheetSearch } from "./ui/Sheet";

/** How often a running sign-in is asked for its output. */
export const SIGN_IN_POLL_MS = 700;

export interface SignInProvider {
  id: string;
  label: string;
  signedIn: boolean;
  paused?: boolean;
}

export type SignInState = ProviderLoginState;

/**
 * Where `omp login` runs. On the phone it is the Android shell's `OmpLocal`
 * bridge; on a computer it is the daemon's Admin-only HTTP routes. The flow
 * below is the same for both, so it only ever talks to this.
 */
export interface SignInTransport {
  list(): Promise<{ providers: SignInProvider[]; error: string | null }>;
  start(id: string): Promise<void>;
  state(): Promise<SignInState>;
  /** A pasted code, redirect URL or API key. */
  send(text: string): Promise<void>;
  cancel(): Promise<void>;
}

function parseLoginState(raw: string): SignInState {
  let next: Partial<SignInState>;
  try {
    next = JSON.parse(raw) as Partial<SignInState>;
  } catch {
    next = {};
  }
  return {
    running: next.running === true,
    exitCode: typeof next.exitCode === "number" ? next.exitCode : null,
    output: typeof next.output === "string" ? next.output : "",
  };
}

/** Credentials stay on this phone: the web layer only relays the choice and pasted text. */
export function bridgeSignInTransport(bridge: OmpLocalBridge): SignInTransport {
  return {
    // Runs omp auth-broker list on a native background thread so the WebView JS thread never stalls.
    list: () =>
      new Promise((resolve) => {
        bridge.providersStart();
        const check = () => {
          let state: { running?: boolean; raw?: string } = {};
          try {
            state = JSON.parse(bridge.providersPoll()) as { running?: boolean; raw?: string };
          } catch {
            state = { running: false, raw: "[]" };
          }
          if (state.running) {
            window.setTimeout(check, 120);
            return;
          }
          const listed = parseProviders(state.raw ?? "[]");
          resolve({
            providers: listed.providers.map((p) => ({
              id: p.id, label: p.label, signedIn: p.signedIn === true,
              paused: "paused" in p && p.paused === true,
            })),
            error: listed.error ?? (listed.providers.length === 0 ? "omp didn’t list any providers." : null),
          });
        };
        window.setTimeout(check, 60);
      }),
    start: async (id) => bridge.loginStart(id),
    state: async () => parseLoginState(bridge.loginState()),
    send: async (text) => bridge.loginInput(text),
    cancel: async () => bridge.loginCancel(),
  };
}

type SignInApi = Pick<
  DaemonApi,
  "listProviders" | "startProviderLogin" | "providerLoginState" | "sendProviderLoginInput" | "cancelProviderLogin"
>;

/** A computer's omp, reached through its daemon (the device must be an administrator). */
export function daemonSignInTransport(api: SignInApi): SignInTransport {
  return {
    list: async () => {
      try {
        return { providers: await api.listProviders(), error: null };
      } catch (cause) {
        return { providers: [], error: humanizeDaemonError(cause) };
      }
    },
    start: (id) => api.startProviderLogin(id),
    state: () => api.providerLoginState(),
    send: (text) => api.sendProviderLoginInput(text),
    cancel: () => api.cancelProviderLogin(),
  };
}

// The providers most people already pay for, in plain names. Ids are omp's
// `auth-broker list` ids; one missing from this omp build is simply not shown.
const FEATURED: readonly { id: string; label: string; detail: string }[] = [
  { id: "anthropic", label: "Claude", detail: "Pro or Max plan" },
  { id: "openai-codex", label: "ChatGPT", detail: "Plus or Pro plan" },
  { id: "github-copilot", label: "GitHub Copilot", detail: "Any Copilot plan" },
  { id: "google-gemini-cli", label: "Gemini CLI", detail: "Google account" },
  { id: "openrouter", label: "OpenRouter", detail: "API key" },
];

/**
 * The page a sign-in needs from the user, read out of omp's output: the link
 * to open and, for device-code providers (Copilot), the code to type there.
 */
export function parseSignInPrompt(output: string): { url: string | null; code: string | null } {
  let url: string | null = null;
  const text = output.replace(/https?:\/\/[^\s<>"')\]]+/gi, (match) => {
    // Sentence punctuation after a link belongs to the sentence.
    const clean = match.replace(/[.,;:!?]+$/, "");
    try {
      const parsed = new URL(clean);
      if (url === null && !parsed.username && !parsed.password) url = parsed.href;
    } catch {
      /* not a link */
    }
    return " ";
  });
  const code = /\b([A-Z0-9]{4,}-[A-Z0-9]{4,})\b/.exec(text)?.[1] ?? null;
  return { url, code };
}

function hasLoopbackCallback(url: string): boolean {
  const authorization = new URL(url);
  const redirect = authorization.searchParams.get("redirect_uri");
  if (!redirect || !authorization.searchParams.get("state")) return false;
  try {
    const target = new URL(redirect);
    return target.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  } catch {
    return false;
  }
}

interface Login {
  id: string;
  state: SignInState;
}

/**
 * The sign-in outlives the surface showing it. The login keeps running
 * natively after Settings closes, but state held in a component made reopening
 * show "Add a provider" while the first login still ran, and a second tap
 * started a second login. Module scope lasts as long as the page. `reported`
 * keeps a remount from announcing the same success twice.
 */
let sharedLogin: Login | null = null;
const loginListeners = new Set<() => void>();
const reported = new WeakSet<Login>();
function setSharedLogin(next: Login | null | ((current: Login | null) => Login | null)): void {
  sharedLogin = typeof next === "function" ? next(sharedLogin) : next;
  for (const listener of loginListeners) listener();
}
function subscribeLogin(listener: () => void): () => void {
  loginListeners.add(listener);
  return () => loginListeners.delete(listener);
}
function getSharedLogin(): Login | null {
  return sharedLogin;
}

const NO_IDS: readonly string[] = [];
/** What a device that may not manage providers lists: nothing (see the list effect). */
const NO_LIST: { providers: SignInProvider[]; error: string | null } = { providers: [], error: null };

/**
 * Signs in to a model provider through omp's own login flow: signed-in
 * providers first, "Add a provider" for the rest, and while a login runs its
 * link, device code and a paste field, all in the page. Shared by Settings
 * (phone and computer) and first-run onboarding.
 */
export function ProviderSignIn({
  transport,
  active,
  canManage = true,
  catalogueProviders = NO_IDS,
  title,
  onSignedIn,
  onStatus,
  onChooseModel,
  openLoopback,
}: {
  /** Must be referentially stable: a new one lists providers again. */
  transport: SignInTransport;
  /** Listing and polling run only while the surface is visible. */
  active: boolean;
  /** False on a device that may not change the computer's accounts: read-only. */
  canManage?: boolean;
  /**
   * Providers that already serve models. The credential store can be one the
   * list cannot read, so a provider with models counts as signed in.
   */
  catalogueProviders?: readonly string[];
  title?: string;
  /** A sign-in just finished. Must be stable: a new identity re-reports it. */
  onSignedIn?: (id: string) => void;
  /** Whether any provider is signed in, as soon as that is known. Must be stable. */
  onStatus?: (signedIn: boolean) => void;
  /** Offers "Choose a model" in the success notice. */
  onChooseModel?: () => void;
  /** The Android shell relays callbacks when omp is running on a paired computer. */
  openLoopback?: (url: string) => string;
}): JSX.Element {
  const [listed, setListed] = useState<{ providers: SignInProvider[]; error: string | null } | null>(() => {
    if (!canManage) return null;
    const cached = peekResource<SignInProvider[]>(readPairingToken(), resourceKeys.providers())?.data;
    return cached && cached.length > 0 ? { providers: cached, error: null } : null;
  });
  const [attempt, setAttempt] = useState(0);
  const login = useSyncExternalStore(subscribeLogin, getSharedLogin, getSharedLogin);
  const [adding, setAdding] = useState(false);
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState("");

  useEffect(() => {
    if (!active) return;
    // A computer answers its provider list to an admin device only, so a phone
    // that may not manage got a 403 shown as a bare "This device doesn't have
    // access" with Try again, and never the reason or the fix. Without the
    // list it still shows which providers work, from the model catalogue.
    if (!canManage) {
      setListed(NO_LIST);
      return;
    }
    let cancelled = false;
    void transport.list().then((result) => {
      if (cancelled) return;
      if (result.providers.length > 0 && !result.error) {
        seedResource(readPairingToken(), resourceKeys.providers(), result.providers, { persist: true });
      }
      setListed(result);
    });
    return () => {
      cancelled = true;
    };
  }, [transport, active, attempt, canManage]);

  // A reloaded page forgets the module state while the login runs on; adopt it
  // once so the page still shows that login instead of "Add a provider".
  useEffect(() => {
    if (!active || !canManage || getSharedLogin()) return;
    let cancelled = false;
    void transport.state().then(
      (state) => {
        if (!cancelled && state.running && !getSharedLogin()) setSharedLogin({ id: state.provider ?? "", state });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [transport, active, canManage]);

  // Only a finished login is stale once the page is left; a running one is
  // exactly what the next visit must find again.
  useEffect(
    () => () => {
      if (sharedLogin && !sharedLogin.state.running) setSharedLogin(null);
    },
    [],
  );

  const running = login?.state.running === true;
  useEffect(() => {
    if (!active || !running) return;
    let last: string | null = null;
    let inFlight = false;
    return startVisibleInterval(
      () => {
        if (inFlight) return;
        inFlight = true;
        transport
          .state()
          .then(
            (state) => {
              const key = JSON.stringify(state);
              if (key === last) return;
              last = key;
              setSharedLogin((current) => (current ? { ...current, state } : current));
            },
            () => undefined, // a missed poll is simply asked again on the next tick
          )
          .finally(() => {
            inFlight = false;
          });
      },
      SIGN_IN_POLL_MS,
      { tickOnShow: true },
    );
  }, [transport, active, running]);

  // Finished with no exit code: the sign-in was cancelled from elsewhere.
  const vanished = login !== null && !login.state.running && login.state.exitCode === null;
  useEffect(() => {
    if (vanished) setSharedLogin(null);
  }, [vanished]);

  const finished = login && !login.state.running && login.state.exitCode !== null ? login : null;
  // omp can exit with code 0 when its provider returns without storing anything.
  const succeeded = finished?.state.exitCode === 0 && !/^No credentials were stored\b/m.test(finished.state.output)
    ? finished : null;
  useEffect(() => {
    if (!succeeded || reported.has(succeeded)) return;
    reported.add(succeeded);
    // The credential now exists: list again so the tick comes from the source.
    setAttempt((n) => n + 1);
    onSignedIn?.(succeeded.id);
  }, [succeeded, onSignedIn]);

  const known = listed?.providers ?? [];
  const paused = known.filter((p) => p.paused);
  const available = known.filter((p) => !p.paused);
  const pausedIds = new Set(paused.map((p) => p.id));
  const usable = (id: string): boolean =>
    !pausedIds.has(id) && (
      // An old model catalogue can still name the removed Gemini CLI OAuth
      // provider or a now-paused Antigravity account. Ask the runtime first.
      (id !== "google-gemini-cli" && id !== "google-antigravity") || available.some((p) => p.id === id)
    );
  const labelOf = (id: string): string =>
    id === ""
      ? "your provider"
      : (known.find((p) => p.id === id)?.label ?? FEATURED.find((p) => p.id === id)?.label ?? providerLabel(id));
  const signedIds = new Set<string>([
    ...known.filter((p) => p.signedIn).map((p) => p.id),
    ...catalogueProviders,
    ...(succeeded?.id ? [succeeded.id] : []),
  ].filter(usable));
  const signed = [...signedIds].map((id) => ({ id, label: labelOf(id) })).sort((a, b) => a.label.localeCompare(b.label));
  const anySigned = signed.length > 0;
  useEffect(() => {
    if (listed) onStatus?.(anySigned);
  }, [listed, anySigned, onStatus]);

  const begin = async (id: string) => {
    setError(null);
    setInput("");
    setStarting(id);
    try {
      await transport.start(id);
      setSharedLogin({ id, state: { running: true, exitCode: null, output: "" } });
    } catch (cause) {
      setError(humanizeDaemonError(cause));
    } finally {
      setStarting(null);
    }
  };

  const cancel = async () => {
    setSharedLogin(null);
    try {
      await transport.cancel();
    } catch (cause) {
      setError(humanizeDaemonError(cause));
    }
  };

  const send = async () => {
    const text = input.trim();
    if (!text) return;
    setInput("");
    try {
      await transport.send(text);
    } catch (cause) {
      setError(humanizeDaemonError(cause));
      setInput(text);
    }
  };

  if (login && login.state.running) {
    const output = login.state.output.trim();
    const { url, code } = parseSignInPrompt(output);
    const useRelay = url !== null && openLoopback !== undefined && hasLoopbackCallback(url);
    const label = labelOf(login.id);
    const printed = (
      <pre
        className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-card px-4 py-3 font-mono text-code text-muted-foreground [overflow-wrap:anywhere]"
        data-testid="provider-output"
      >
        {output}
      </pre>
    );
    return (
      <div className="flex min-w-0 flex-col gap-6" data-testid="provider-sign-in">
        <RowGroup title={title}>
          <Row
            leading={login.id ? <ProviderLogo provider={login.id} className="size-[22px]" /> : <KeyRoundIcon />}
            title={label}
            subtitle="Signing in…"
            trailing={
              <Button size="sm" variant="secondary" onClick={() => void cancel()} data-testid="provider-cancel">
                Cancel
              </Button>
            }
          />
        </RowGroup>
        {error ? <Notice tone="danger" onDismiss={() => setError(null)}>{error}</Notice> : null}
        {url ? (
          useRelay ? (
            <Button variant="primary" size="lg" className="w-full" data-testid="provider-auth-link"
              onClick={() => setError(openLoopback(url) || null)}>
              <ExternalLinkIcon data-icon="inline-start" />
              Open sign-in page
            </Button>
          ) : (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(buttonVariants({ variant: "primary", size: "lg" }), "w-full")}
              data-testid="provider-auth-link"
            >
              <ExternalLinkIcon aria-hidden data-icon="inline-start" />
              Open sign-in page
            </a>
          )
        ) : null}
        {code ? (
          <div className="flex min-w-0 flex-col items-center gap-1 rounded-xl bg-card px-4 py-4" data-testid="provider-device-code">
            <p className="text-note text-tertiary">Type this on the sign-in page</p>
            <p className="select-all break-all font-mono text-large-title font-semibold tracking-widest">{code}</p>
            <CopyButton text={code} label="Copy code" showLabel />
          </div>
        ) : null}
        {!useRelay ? (
          <form
            className="flex min-w-0 items-center rounded-full border border-transparent bg-card pr-1.5 transition-colors focus-within:border-foreground/25"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            <Input
              id="provider-paste"
              aria-label="Code, redirect link or API key"
              placeholder="Paste a code, link or key"
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="flex-1 bg-transparent focus-visible:border-transparent"
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
            <Button type="submit" variant="primary" size="icon-sm" aria-label="Send" disabled={!input.trim()}>
              <ArrowUpIcon aria-hidden />
            </Button>
          </form>
        ) : null}
        {/* What omp's own sign-in prints. The button and the field above carry it, so it waits behind Details. */}
        {output && (url || code) ? <NoticeDetails>{printed}</NoticeDetails> : output ? printed : null}
      </div>
    );
  }

  const failed = succeeded ? null : finished;
  const addRow = (
    <RowGroup>
      <Row
        leading={<PlusIcon />}
        title="Add a provider"
        chevron
        disabled={starting !== null || available.length === 0}
        onClick={() => setAdding(true)}
        testId="provider-add"
      />
    </RowGroup>
  );

  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="provider-sign-in">
      {succeeded && usable(succeeded.id) ? (
        <Notice
          tone="success"
          action={onChooseModel ? { label: "Choose a model", onClick: onChooseModel } : undefined}
          onDismiss={() => setSharedLogin(null)}
          testId="provider-signed-in"
        >
          Signed in to {labelOf(succeeded.id)}.
        </Notice>
      ) : null}
      {failed ? (
        <div className="flex min-w-0 flex-col gap-2">
          <Notice
            tone="danger"
            action={available.some((p) => p.id === failed.id) ? { label: "Retry", onClick: () => void begin(failed.id) } : undefined}
            onDismiss={() => setSharedLogin(null)}
            testId="provider-failed"
          >
            Couldn’t sign in to {labelOf(failed.id)}.
          </Notice>
          {failed.state.output.trim() ? (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-card px-4 py-3 font-mono text-code text-muted-foreground [overflow-wrap:anywhere]">
              {failed.state.output.trim()}
            </pre>
          ) : null}
        </div>
      ) : null}
      {error ? <Notice tone="danger" onDismiss={() => setError(null)}>{error}</Notice> : null}
      {listed === null && !anySigned ? (
        <RowGroup title={title}>
          <RowSkeleton leading />
          <RowSkeleton leading />
        </RowGroup>
      ) : (
        <>
          {listed?.error ? (
            <Notice tone="danger" action={{ label: "Retry", onClick: () => { setListed(null); setAttempt((n) => n + 1); } }}>
              {listed.error}
            </Notice>
          ) : null}
          {anySigned ? (
            <RowGroup title={title} aria-label="Signed in">
              {signed.map((p) => (
                <Row
                  key={p.id}
                  testId="provider-signed-in-row"
                  leading={<ProviderLogo provider={p.id} className="size-[22px]" />}
                  title={p.label}
                  trailing={<CheckIcon aria-label="Signed in" className="size-5 text-success" strokeWidth={2.25} />}
                />
              ))}
            </RowGroup>
          ) : !listed?.error ? (
            <EmptyState
              icon={<KeyRoundIcon />}
              title="No providers yet"
              description={
                canManage ? (
                  undefined
                ) : (
                  <>
                    Only an admin device can add providers. <BecomeAdmin />
                  </>
                )
              }
              action={canManage && available.length > 0 ? { label: "Add a provider", onClick: () => setAdding(true) } : undefined}
              testId="provider-empty"
            />
          ) : null}
          {paused.length > 0 ? (
            <RowGroup title="Paused">
              {paused.map((p) => (
                <Row
                  key={p.id}
                  testId="provider-paused-row"
                  leading={<ProviderLogo provider={p.id} className="size-[22px]" />}
                  title={p.label}
                  subtitle={<>In omp settings, add <code>{p.id}</code> to <code>auth.unpausedProviders</code>.</>}
                />
              ))}
            </RowGroup>
          ) : null}
          {canManage ? (
            anySigned ? addRow : null
          ) : anySigned ? (
            <p className="px-4 text-note text-tertiary" data-testid="provider-read-only">
              Only an admin device can add providers. <BecomeAdmin />
            </p>
          ) : null}
        </>
      )}
      {canManage ? (
        <AddProviderSheet
          open={adding}
          onOpenChange={setAdding}
          providers={available}
          signedIds={signedIds}
          onPick={(id) => {
            setAdding(false);
            void begin(id);
          }}
        />
      ) : null}
    </div>
  );
}

function AddProviderSheet({
  open,
  onOpenChange,
  providers,
  signedIds,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: readonly SignInProvider[];
  signedIds: ReadonlySet<string>;
  onPick: (id: string) => void;
}): JSX.Element {
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (open) setQuery("");
  }, [open]);
  const needle = query.trim().toLowerCase();
  const matches = (id: string, label: string) => !needle || label.toLowerCase().includes(needle) || id.toLowerCase().includes(needle);
  const featured = FEATURED.filter((f) => providers.some((p) => p.id === f.id) && matches(f.id, f.label));
  const others = providers
    .filter((p) => !FEATURED.some((f) => f.id === p.id) && matches(p.id, p.label))
    .sort((a, b) => a.label.localeCompare(b.label));
  const row = (id: string, label: string, detail?: string) => (
    <Row
      key={id}
      testId={`provider-${id}`}
      leading={<ProviderLogo provider={id} className="size-[22px]" />}
      title={label}
      subtitle={detail}
      trailing={
        signedIds.has(id) ? (
          <CheckIcon aria-label="Signed in" className="size-5 text-success" strokeWidth={2.25} />
        ) : undefined
      }
      onClick={() => onPick(id)}
    />
  );
  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Add a provider"
      testId="provider-add-sheet"
      subHeader={
        <div className="px-4 pb-3">
          <SheetSearch value={query} onChange={setQuery} placeholder="Search" testId="provider-search" />
        </div>
      }
    >
      <div className="space-y-6">
        {featured.length > 0 ? <RowGroup title="Popular">{featured.map((f) => row(f.id, f.label, f.detail))}</RowGroup> : null}
        {others.length > 0 ? (
          <RowGroup title={featured.length > 0 ? "More" : undefined}>{others.map((p) => row(p.id, p.label))}</RowGroup>
        ) : null}
        {featured.length === 0 && others.length === 0 ? (
          <Notice tone="info" icon={SearchIcon} action={{ label: "Clear search", onClick: () => setQuery("") }}>
            No matching providers.
          </Notice>
        ) : null}
      </div>
    </BottomSheet>
  );
}
