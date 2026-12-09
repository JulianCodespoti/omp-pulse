package com.omppulse.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import androidx.core.content.FileProvider;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import java.io.File;
import java.io.FileOutputStream;

/** Non-secret shell facts: capability marker, system font scale, system bars, file export, and pending share handoff. */
public final class NativeShellMarker {
    private static final String TAG = "OmpNativeShell";
    private static final int MAX_EXPORT_BYTES = 20 * 1024 * 1024;
    private final Context context;

    public NativeShellMarker(Context context) {
        this.context = context;
    }

    @JavascriptInterface public boolean senderRequired() { return true; }

    /**
     * The system font size (Settings › Display), e.g. 0.9 on a phone set one
     * step small. The page applies it to its root rem (platform/appearance.ts),
     * so it scales text and boxes together the way sp scales a native app;
     * WebView textZoom stays pinned at 100 because it grows text only.
     */
    @JavascriptInterface public float fontScale() {
        return context.getResources().getConfiguration().fontScale;
    }

    /** Switch Android status/navigation bar icon ink when the user toggles Light vs Dark backgrounds. */
    @JavascriptInterface public void setLightSystemBars(boolean light) {
        if (!(context instanceof Activity)) return;
        Activity activity = (Activity) context;
        activity.runOnUiThread(() -> {
            try {
                WindowInsetsControllerCompat controller =
                        WindowCompat.getInsetsController(activity.getWindow(), activity.getWindow().getDecorView());
                if (controller != null) {
                    controller.setAppearanceLightStatusBars(light);
                    controller.setAppearanceLightNavigationBars(light);
                }
                if (activity instanceof OmpShellActivity) {
                    ((OmpShellActivity) activity).setShellBackgroundColor(light ? Color.rgb(250, 250, 250) : Color.BLACK);
                }
            } catch (Exception ignored) {}
        });
    }

    /** Return and clear any content shared into the app via Android ACTION_SEND. */
    @JavascriptInterface public String takePendingShare() {
        return PendingShare.take();
    }

    /**
     * Write a base64-encoded blob to cacheDir/exports and open Android's native
     * share/save sheet via FileProvider. Replaces broken WebView <a download>
     * and absent navigator.share({ files }) support on Android WebView.
     */
    @JavascriptInterface public boolean saveOrShareFile(String name, String mimeType, String base64Data) {
        if (base64Data == null || base64Data.isEmpty()) return false;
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
            if (!(context instanceof Activity)) chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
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
