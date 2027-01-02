type NativeBridge = {
  saveOrShareFile?: (name: string, mimeType: string, base64Data: string) => boolean;
  takePendingShare?: () => string | null;
  setLightSystemBars?: (light: boolean) => void;
  captureScreen?: (left: number, top: number, width: number, height: number) => string | null | undefined;
  takeCapture?: (id: string) => string | null | undefined;
};

type CapacitorWindow = Window & {
  Capacitor?: { isNativePlatform?: () => boolean };
  OmpNative?: NativeBridge;
};

export interface PendingSharePayload {
  text?: string;
  files?: Array<{ name: string; mimeType: string; dataBase64: string }>;
}

/**
 * True inside the installed Android shell. Its WebView hands `<a download>`
 * blob:/data: URLs to a DownloadListener that silently fails, so saving a file
 * there has to go through the native FileProvider share sheet instead.
 */
export function isNativeShell(): boolean {
  if (typeof window === "undefined") return false;
  const cap = (window as CapacitorWindow).Capacitor;
  return typeof cap?.isNativePlatform === "function" && cap.isNativePlatform() === true;
}

/**
 * Up to 0.4.1 the app gave its own controls (pairings, notifications, which computer to use) to every frame in
 * it. The version that stopped is the one that learned to photograph the screen. People update the app by hand,
 * often long after the computer that serves this client, so a page has to stay out of it until then.
 */
export function givesPagesItsControls(): boolean {
  return isNativeShell() && !(window as CapacitorWindow).OmpNative?.captureScreen;
}

function hasNativeFileExport(): boolean {
  if (typeof window === "undefined") return false;
  return typeof (window as CapacitorWindow).OmpNative?.saveOrShareFile === "function";
}

/** Whether the share sheet accepts a file with this name and type. */
export function canShareFile(name: string, type = ""): boolean {
  if (hasNativeFileExport()) return true;
  if (typeof navigator === "undefined" || typeof navigator.share !== "function") return false;
  if (typeof navigator.canShare !== "function") return false;
  try {
    return navigator.canShare({ files: [new File([], name, { type })] });
  } catch {
    return false;
  }
}

/** How this platform saves a file: a download in a browser, the share sheet in the shell, or not at all. */
export function fileSaveMode(name: string, type = ""): "download" | "share" | null {
  if (!isNativeShell()) return "download";
  return canShareFile(name, type) ? "share" : null;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Photograph a rectangle in this page's CSS pixels. A non-null return means
 * the screen may change now. The promise resolves to the image, or null if
 * encoding or delivery fails. Outside Android or on refusal, return null immediately.
 */
export function captureScreen(area: { left: number; top: number; width: number; height: number }): Promise<Blob | null> | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as CapacitorWindow).OmpNative;
  if (!bridge?.captureScreen || !bridge.takeCapture) return null;
  const { left, top, width, height } = area;
  const viewport = window.visualViewport;
  const id = bridge.captureScreen(
    left - (viewport?.offsetLeft ?? 0),
    top - (viewport?.offsetTop ?? 0),
    width,
    height,
  );
  if (!id) return null;
  return readCapture(bridge.takeCapture, id);
}

// Many times what a slow phone needs for a sharp screen. The page is used meanwhile.
const CAPTURE_MS = 10_000;

async function readCapture(take: (id: string) => string | null | undefined, id: string): Promise<Blob | null> {
  const started = performance.now();
  let image: string | null | undefined;
  // Android says "" until the picture is made. One call that waited for it stopped the page,
  // and gave up after a second: the comment went out without its picture.
  do {
    await new Promise((resolve) => setTimeout(resolve, 100));
    image = take(id);
  } while (image === "" && performance.now() - started < CAPTURE_MS);
  return image ? (await fetch(image)).blob() : null;
}

/**
 * Save a file the way this platform can. `false` when it cannot (shell
 * without file sharing) or the person dismissed the share sheet.
 */
export async function saveBlob(blob: Blob, name: string): Promise<boolean> {
  const mode = fileSaveMode(name, blob.type);
  if (mode === "share") {
    const nativeSave = (window as CapacitorWindow).OmpNative?.saveOrShareFile;
    if (typeof nativeSave === "function") {
      const base64 = await blobToBase64(blob);
      return nativeSave(name, blob.type || "application/octet-stream", base64);
    }
    try {
      await navigator.share({ files: [new File([blob], name, { type: blob.type })] });
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return false;
      throw error;
    }
  }
  if (mode !== "download") return false;
  const anchor = document.createElement("a");
  const url = URL.createObjectURL(blob);
  try {
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
  return true;
}

/** Consume any content shared into the Android app via ACTION_SEND. */
export function takePendingShare(): PendingSharePayload | null {
  if (typeof window === "undefined") return null;
  const raw = (window as CapacitorWindow).OmpNative?.takePendingShare?.();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PendingSharePayload;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Convert a base64-encoded shared file from Android into a browser File object. */
export function base64ToFile(name: string, mimeType: string, dataBase64: string): File {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], name || "shared", { type: mimeType || "application/octet-stream" });
}
