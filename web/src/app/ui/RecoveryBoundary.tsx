import { Component, Suspense, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ArrowLeftIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { prepareForReload } from "../../runtime/prepare-for-reload";
import { LazyModuleError } from "./retryable-lazy";

export class RecoveryBoundary extends Component<{
  children: ReactNode;
  fallback: (retry: () => void, error: unknown) => ReactNode;
}, { failed: boolean; error: unknown }> {
  state: { failed: boolean; error: unknown } = { failed: false, error: null };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error };
  }

  private retry = () => this.setState({ failed: false, error: null });

  render() {
    return this.state.failed ? this.props.fallback(this.retry, this.state.error) : this.props.children;
  }
}

export function RecoveryMessage({ onRetry, error, visible = true }: { onRetry: () => void; error: unknown; visible?: boolean }) {
  const reloadRequired = error instanceof LazyModuleError;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const active = useRef(true);
  const busy = useRef(false);
  useLayoutEffect(() => {
    active.current = visible;
    return () => { active.current = false; };
  }, [visible]);
  const recover = async () => {
    if (!reloadRequired) { onRetry(); return; }
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setSaveError(false);
    try {
      await prepareForReload();
      // Back can dismiss this surface while photo persistence is pending.
      if (active.current) window.location.reload();
    } catch {
      if (active.current) setSaveError(true);
    } finally {
      busy.current = false;
      if (active.current) setSaving(false);
    }
  };
  return (
    <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-1 px-4 py-10 text-center">
      <TriangleAlertIcon aria-hidden className="mb-2 size-6 text-tertiary" strokeWidth={1.5} />
      <p className="text-ui font-medium text-foreground">Couldn’t open this</p>
      {saveError ? <p className="max-w-sm text-meta text-danger">Couldn’t save your drafts. Keep this window open and try again.</p> : null}
      <Button className="mt-4" disabled={saving} onClick={() => { void recover(); }}>{saving ? "Saving drafts…" : reloadRequired ? "Reload" : "Retry"}</Button>
    </div>
  );
}

function ScreenFallback({ title, onBack, onRetry, error }: {
  title: string;
  onBack?: () => void;
  onRetry?: () => void;
  error?: unknown;
}) {
  return (
    <main className="flex h-dvh flex-col bg-background">
      <header className="flex h-14 shrink-0 items-center gap-2 px-2 pt-[env(safe-area-inset-top)] box-content">
        {onBack ? <Button aria-label="Back" size="icon" variant="ghost" onClick={onBack}><ArrowLeftIcon /></Button> : null}
        <h1 className="text-title font-medium">{title}</h1>
      </header>
      {onRetry ? <RecoveryMessage onRetry={onRetry} error={error} /> : <div role="status" aria-busy="true" className="flex flex-1 items-center justify-center"><Spinner size={20} className="text-muted-foreground" label="Loading" /></div>}
    </main>
  );
}

/** Only the failed surface unmounts; sibling screens keep their drafts and navigation. */
export function ScreenBoundary({ title, onBack, loading, children }: {
  title: string;
  onBack?: () => void;
  loading?: ReactNode;
  children: ReactNode;
}) {
  return (
    <RecoveryBoundary fallback={(retry, error) => <ScreenFallback title={title} onBack={onBack} onRetry={retry} error={error} />}>
      <Suspense fallback={loading === undefined ? <ScreenFallback title={title} onBack={onBack} /> : loading}>
        {children}
      </Suspense>
    </RecoveryBoundary>
  );
}
