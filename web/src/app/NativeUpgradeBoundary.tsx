import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeftIcon, DownloadIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

import { Notice } from "./ui/Notice";
import { humanizeDaemonError } from "./ui/OwnedBySession";
import {
  loadDraftAttachments,
  offlineQueueNamespaceForCredential,
  recoverCommand,
  saveDraftAttachments,
  type QueuedImage,
} from "../runtime/offline-queue";
import { useDelayedLoading } from "../runtime/resource-cache";
import { recoverDraft } from "./composer/use-draft";
import { isDirectorSessionPath } from "./director/director-state";

type Recovery = {
  noLegacyData?: boolean;
  text?: string;
  images?: (QueuedImage & { name: string })[];
  recording?: string;
  commands?: { commandId: string; text: string; images: QueuedImage[] }[];
};
type Scope = { token: string; sessionPath: string };
type UpgradePlugin = {
  readSession(scope: Scope): Promise<Recovery>;
  acknowledgeSession(scope: Scope): Promise<void>;
};
const plugin = (window as Window & {
  Capacitor?: { Plugins?: { OmpNativeUpgrade?: UpgradePlugin } };
}).Capacitor?.Plugins?.OmpNativeUpgrade;

// Serialize StrictMode's duplicate effect without ever retaining credentials or
// large image payloads after an import settles.
const pending = new Map<string, Promise<string | undefined>>();
// Do not block the editor a second time once Android has handed over its draft.
const settled = new Set<string>();
let noLegacyData = false;
const scopeKey = (scope: Scope) => `${offlineQueueNamespaceForCredential(scope.token)}:${scope.sessionPath}`;
function recover(scope: Scope): Promise<string | undefined> {
  const namespace = offlineQueueNamespaceForCredential(scope.token);
  const key = scopeKey(scope);
  const existing = pending.get(key);
  if (existing) return existing;
  const job = (async () => {
    const saved = await plugin!.readSession(scope);
    if (saved.text) recoverDraft(scope.sessionPath, saved.text, namespace);
    if (saved.images?.length) {
      const images = await loadDraftAttachments(scope.sessionPath, namespace);
      for (const image of saved.images) {
        if (!images.some((entry) => entry.data === image.data && entry.mimeType === image.mimeType)) {
          images.push({ ...image, previewUrl: `data:${image.mimeType};base64,${image.data}`, width: 0, height: 0 });
        }
      }
      await saveDraftAttachments(scope.sessionPath, images, namespace);
    }
    for (const command of saved.commands ?? []) {
      await recoverCommand({ ...command, sessionPath: scope.sessionPath, namespace });
    }
    if (saved.commands !== undefined) await plugin!.acknowledgeSession(scope);
    if (saved.noLegacyData) noLegacyData = true;
    else if (!saved.recording) settled.add(key);
    return saved.recording;
  })().finally(() => pending.delete(key));
  pending.set(key, job);
  return job;
}

/** Only installed native-UI upgrades pass through this; the PWA is unchanged. */
export function NativeUpgradeBoundary({ token, sessionPath, children, loading, onBack }: {
  token: string;
  sessionPath: string | null;
  children: ReactNode;
  loading: ReactNode;
  onBack: () => void;
}) {
  // Director sessions never existed in the legacy native shell, and an empty
  // sessionPath has no legacy session to migrate.
  const key = plugin && !noLegacyData && sessionPath && !isDirectorSessionPath(sessionPath)
    ? scopeKey({ token, sessionPath }) : null;
  const skipUpgrade = !key || settled.has(key);
  // Scope the result, not the whole chat tree. A readiness flag alone would
  // allow the next editor to open a frame before its native draft arrived.
  const [result, setResult] = useState<
    { key: string; recording?: string } | { key: string; error: string }
  >();
  const here = result?.key === key ? result : undefined;
  const error = here && "error" in here ? here.error : "";
  const recording = here && "recording" in here ? here.recording : undefined;
  const ready = skipUpgrade || (!!here && !("error" in here));
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setResult(undefined);
    if (skipUpgrade || !sessionPath || !key) return;
    let active = true;
    void recover({ token, sessionPath }).then(audio => {
      if (active) setResult({ key, recording: audio });
    }).catch((failure: unknown) => {
      if (active) setResult({ key, error: humanizeDaemonError(failure) });
    });
    return () => { active = false; };
  }, [token, sessionPath, key, attempt, skipUpgrade]);
  // Keep the chat frame through a quick check. Even the first chat on a
  // clean install has to wait for Android to confirm that no drafts exist.
  const showProgress = useDelayedLoading(!ready && !error, 120);
  if (!ready) {
    if (!error && !showProgress) return loading;
    return (
      <main className="flex h-full flex-col gap-6 overflow-auto bg-background px-4 pb-[max(2rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))]">
        <Button variant="ghost" size="icon" aria-label="Back to chats" className="-ml-2" onClick={onBack}>
          <ArrowLeftIcon />
        </Button>
        {error ? (
          <Notice
            tone="danger"
            title="Couldn’t bring over your saved work"
            action={{ label: "Retry", onClick: () => setAttempt((n) => n + 1) }}
          >
            {error} Nothing was deleted.
          </Notice>
        ) : (
          <p className="flex items-center gap-2 text-ui text-muted-foreground" role="status">
            <Spinner size={16} label={null} />
            Bringing over your saved work…
          </p>
        )}
      </main>
    );
  }
  return <>
    {children}
    {recording ? (
      <aside
        className="fixed inset-x-4 top-[max(4rem,calc(env(safe-area-inset-top)+3.5rem))] z-sheet flex items-center gap-2 rounded-xl glass-toast py-1 pl-4 pr-1"
        aria-label="Recovered voice recording"
      >
        <span className="min-w-0 flex-1 text-ui">We kept a voice recording</span>
        <Button
          variant="ghost"
          size="icon"
          nativeButton={false}
          aria-label="Save recording"
          render={<a download="recovered-recording.m4a" href={`data:audio/mp4;base64,${recording}`} />}
        >
          <DownloadIcon />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Dismiss" onClick={() => { if (key) setResult({ key }); }}>
          <XIcon />
        </Button>
      </aside>
    ) : null}
  </>;
}
