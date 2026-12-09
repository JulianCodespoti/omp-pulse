package com.omppulse.app;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Holds content shared into omp-pulse from another Android app via
 * {@code ACTION_SEND} / {@code ACTION_SEND_MULTIPLE} until the WebView's
 * composer consumes it.
 *
 * Reads content URIs on a background thread so large screenshots never block
 * the main thread, and caps file counts/sizes so memory stays bounded.
 */
final class PendingShare {
    private static final String TAG = "OmpPendingShare";
    private static final int MAX_FILES = 8;
    private static final int MAX_IMAGE_BYTES = 10 * 1024 * 1024;
    private static final int MAX_TEXT_BYTES = 256 * 1024;

    private static final AtomicReference<String> PENDING = new AtomicReference<>(null);
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private PendingShare() {}

    static boolean isShareIntent(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        return Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action);
    }

    static boolean hasPending() {
        return PENDING.get() != null;
    }

    static String take() {
        return PENDING.getAndSet(null);
    }

    @SuppressWarnings("deprecation")
    static void ingestAsync(Context context, Intent intent, Runnable onReady) {
        if (!isShareIntent(intent)) return;
        final Context app = context.getApplicationContext();
        final String action = intent.getAction();
        final String intentType = intent.getType();
        final String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        final String extraText = intent.getStringExtra(Intent.EXTRA_TEXT);

        final List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri uri = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                    : intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) uris.add(uri);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                    : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) {
                for (Uri u : list) {
                    if (u != null && uris.size() < MAX_FILES) uris.add(u);
                }
            }
        }

        Thread worker = new Thread(() -> {
            try {
                JSONObject payload = new JSONObject();
                StringBuilder text = new StringBuilder();
                if (subject != null && !subject.trim().isEmpty()) {
                    text.append(subject.trim());
                }
                if (extraText != null && !extraText.trim().isEmpty()) {
                    if (text.length() > 0) text.append("\n\n");
                    text.append(extraText.trim());
                }
                if (text.length() > 0) payload.put("text", text.toString());

                JSONArray files = new JSONArray();
                ContentResolver cr = app.getContentResolver();
                for (Uri uri : uris) {
                    if (files.length() >= MAX_FILES) break;
                    JSONObject item = readUri(cr, uri, intentType);
                    if (item != null) files.put(item);
                }
                if (files.length() > 0) payload.put("files", files);
                if (payload.length() == 0) return;

                PENDING.set(payload.toString());
                if (onReady != null) MAIN.post(onReady);
            } catch (Throwable e) {
                Log.w(TAG, "Failed to read shared content", e);
            }
        }, "omp-share-ingest");
        worker.setDaemon(true);
        worker.start();
    }

    private static JSONObject readUri(ContentResolver cr, Uri uri, String fallbackMime) {
        try {
            String mime = cr.getType(uri);
            if (mime == null || mime.isEmpty()) mime = fallbackMime != null ? fallbackMime : "application/octet-stream";
            boolean isImage = mime.startsWith("image/");
            int limit = isImage ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES;
            String name = displayName(cr, uri, isImage ? "shared-image.png" : "shared.txt");
            byte[] bytes;
            try (InputStream in = cr.openInputStream(uri)) {
                if (in == null) return null;
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16 * 1024];
                int total = 0;
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > limit) {
                        Log.w(TAG, "Skipping oversized shared file (" + total + " bytes)");
                        return null;
                    }
                    out.write(buf, 0, n);
                }
                bytes = out.toByteArray();
            }
            if (bytes.length == 0) return null;
            JSONObject obj = new JSONObject();
            obj.put("name", name);
            obj.put("mimeType", mime);
            obj.put("dataBase64", Base64.encodeToString(bytes, Base64.NO_WRAP));
            return obj;
        } catch (Throwable e) {
            Log.w(TAG, "Could not read shared URI", e);
            return null;
        }
    }

    private static String displayName(ContentResolver cr, Uri uri, String fallback) {
        try (Cursor c = cr.query(uri, new String[]{ OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String name = c.getString(idx);
                    if (name != null && !name.trim().isEmpty()) return name.trim();
                }
            }
        } catch (Throwable ignored) {}
        String last = uri.getLastPathSegment();
        return (last != null && !last.trim().isEmpty()) ? last.trim() : fallback;
    }
}
