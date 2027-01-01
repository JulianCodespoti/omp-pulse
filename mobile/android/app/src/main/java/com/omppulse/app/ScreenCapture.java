package com.omppulse.app;

import android.graphics.Bitmap;
import android.graphics.Rect;
import android.os.AsyncTask;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.PixelCopy;
import android.view.Window;
import android.webkit.WebView;
import androidx.annotation.RequiresApi;

import java.io.ByteArrayOutputStream;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Only the JavaBridge thread waits. PixelCopy and encoding have separate deadlines. */
@RequiresApi(Build.VERSION_CODES.O)
final class ScreenCapture {
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final int MAX_BYTES = 1_500_000;
    private static final Executor ENCODER = Executors.newSingleThreadExecutor();
    private final PendingCapture<Bitmap> pending = new PendingCapture<>(ENCODER, ScreenCapture::encode, Bitmap::recycle);
    private final OmpShellActivity shell;
    private final ShellPage page;

    ScreenCapture(OmpShellActivity shell, ShellPage page) {
        this.shell = shell;
        this.page = page;
    }

    String capture(String document, double left, double top, double width, double height) {
        CompletableFuture<Bitmap> copied = new CompletableFuture<>();
        MAIN.post(() -> start(document, copied, left, top, width, height));
        Bitmap bitmap = await(copied);
        return bitmap == null ? null : pending.offer(document, bitmap);
    }

    String take(String document, String id) {
        CompletableFuture<String> picture = pending.take(document, id);
        if (picture == null) return null;
        CompletableFuture<String> delivery = new CompletableFuture<>();
        picture.whenComplete((url, error) -> {
            if (url == null) delivery.complete(null);
            else MAIN.post(() -> delivery.complete(visible(document) ? url : null));
        });
        String url = await(delivery);
        if (url == null) picture.complete(null);
        return url;
    }

    void clear() {
        pending.clear();
    }

    private static <T> T await(CompletableFuture<T> result) {
        try {
            return result.get(1, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (TimeoutException ignored) {
            // PixelCopy itself cannot be cancelled. Its callback still owns the bitmap.
        } catch (ExecutionException e) {
            return null;
        }
        // Resolve the race between our deadline and the callback handing over the bitmap.
        return result.complete(null) ? null : result.getNow(null);
    }

    private boolean visible(String document) {
        return page.trustedUrl(document) != null && shell.canCapture(page);
    }

    @SuppressWarnings("deprecation") // One snapshot of the current WebView scale, including page zoom.
    private void start(String document, CompletableFuture<Bitmap> copied,
            double left, double top, double width, double height) {
        if (copied.isDone() || !visible(document)) {
            copied.complete(null);
            return;
        }
        WebView view = page.view;
        int[] location = new int[2];
        view.getLocationInWindow(location); // Includes the shell's system-bar and keyboard insets.
        CaptureBounds bounds = CaptureBounds.clip(left, top, width, height, view.getScale(),
                view.getWidth(), view.getHeight(), location[0], location[1]);
        if (bounds == null) {
            copied.complete(null);
            return;
        }
        Rect source = new Rect(bounds.left, bounds.top, bounds.right, bounds.bottom);
        Window window = shell.getWindow();
        AsyncTask.THREAD_POOL_EXECUTOR.execute(() -> copy(document, copied, window, source));
    }

    private void copy(String document, CompletableFuture<Bitmap> copied, Window window, Rect source) {
        if (copied.isDone()) return;
        Bitmap bitmap = Bitmap.createBitmap(source.width(), source.height(), Bitmap.Config.ARGB_8888);
        try {
            PixelCopy.request(window, source, bitmap, status -> {
                if (status == PixelCopy.SUCCESS && visible(document) && copied.complete(bitmap)) return;
                bitmap.recycle();
                copied.complete(null);
            }, MAIN);
        } catch (IllegalArgumentException e) { // A window whose surface went away.
            bitmap.recycle();
            copied.complete(null);
        }
    }

    private static String encode(Bitmap bitmap) {
        ImageBytes bytes = new ImageBytes();
        String image = bytes.encode(bitmap, Bitmap.CompressFormat.PNG, 100, "image/png");
        // Prefer lossless text. Photo-heavy pages can exceed the attachment budget.
        for (int quality = 94; image == null && quality >= 82; quality -= 12) {
            image = bytes.encode(bitmap, Bitmap.CompressFormat.JPEG, quality, "image/jpeg");
        }
        return image;
    }

    private static final class ImageBytes extends ByteArrayOutputStream {
        String encode(Bitmap bitmap, Bitmap.CompressFormat format, int quality, String type) {
            reset();
            if (!bitmap.compress(format, quality, this) || count > MAX_BYTES) return null;
            return "data:" + type + ";base64," + Base64.encodeToString(buf, 0, count, Base64.NO_WRAP);
        }
    }
}
