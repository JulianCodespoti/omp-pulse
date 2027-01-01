package com.omppulse.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileOutputStream;

/** Raw receiver. Only the trusted top document gets the keyed OmpNative facade. */
public final class NativeShellMarker {
    private static final String TAG = "OmpNativeShell";
    private static final int MAX_EXPORT_BYTES = 20 * 1024 * 1024;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private final OmpShellActivity context;
    private final ShellPage page;
    private final ScreenCapture captures;

    NativeShellMarker(OmpShellActivity context, ShellPage page) {
        this.context = context;
        this.page = page;
        captures = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? new ScreenCapture(context, page) : null;
    }

    // Used only by document-start and pagehide, never put on either facade.
    @JavascriptInterface public String open(String key) {
        String document = page.documents.open(key);
        if (document != null && captures != null) captures.clear();
        return document;
    }

    @JavascriptInterface public void leave(String document) {
        if (page.documents.owns(document) && captures != null) captures.clear();
        page.documents.leave(document);
    }

    private boolean trusted(String document) { return page.trustedUrl(document) != null; }

    @JavascriptInterface public boolean senderRequired(String document) { return trusted(document); }

    /**
     * The system font size (Settings › Display), e.g. 0.9 on a phone set one
     * step small. The page applies it to its root rem (platform/appearance.ts),
     * so it scales text and boxes together the way sp scales a native app;
     * WebView textZoom stays pinned at 100 because it grows text only.
     */
    @JavascriptInterface public float fontScale(String document) {
        return trusted(document) ? context.getResources().getConfiguration().fontScale : 1;
    }

    /** Switch Android status/navigation bar icon ink when the user toggles Light vs Dark backgrounds. */
    @JavascriptInterface public void setLightSystemBars(String document, boolean light) {
        if (!trusted(document)) return;
        MAIN.post(() -> {
            if (trusted(document)) page.setLightBars(light);
        });
    }

    /** Return and clear any content shared into the app via Android ACTION_SEND. */
    @JavascriptInterface public String takePendingShare(String document) {
        return trusted(document) ? PendingShare.take() : null;
    }

    /** Returns once the requested visual-viewport pixels are safe from later UI changes. */
    @JavascriptInterface public String captureScreen(String document, double left, double top, double width, double height) {
        if (captures == null || !trusted(document)) return null;
        return captures.capture(document, left, top, width, height);
    }

    @JavascriptInterface public String takeCapture(String document, String id) {
        if (captures == null || !trusted(document)) return null;
        return captures.take(document, id);
    }

    /**
     * Write a base64-encoded blob to cacheDir/exports and open Android's native
     * share/save sheet via FileProvider. Replaces broken WebView <a download>
     * and absent navigator.share({ files }) support on Android WebView.
     */
    @JavascriptInterface public boolean saveOrShareFile(String document, String name, String mimeType, String base64Data) {
        if (!trusted(document) || base64Data == null || base64Data.isEmpty()) return false;
        try {
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            if (bytes.length == 0 || bytes.length > MAX_EXPORT_BYTES) return false;
            String safeName = sanitizeExportName(name);
            File dir = new File(context.getCacheDir(), "exports");
            if (!dir.exists() && !dir.mkdirs()) return false;
            File out = new File(dir, safeName);
            try (FileOutputStream fos = new FileOutputStream(out)) {
                fos.write(bytes);
            }
            Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", out);
            String type = (mimeType != null && !mimeType.trim().isEmpty()) ? mimeType.trim() : "*/*";
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(type);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.putExtra(Intent.EXTRA_SUBJECT, safeName);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, safeName);
            context.startActivity(chooser);
            return true;
        } catch (Throwable e) {
            Log.w(TAG, "saveOrShareFile failed", e);
            return false;
        }
    }

    private static String sanitizeExportName(String raw) {
        if (raw == null || raw.trim().isEmpty()) return "export.txt";
        String cleaned = raw.trim().replace('\\', '_').replace('/', '_').replace("..", "_");
        if (cleaned.length() > 120) cleaned = cleaned.substring(cleaned.length() - 120);
        return cleaned.isEmpty() ? "export.txt" : cleaned;
    }
}
