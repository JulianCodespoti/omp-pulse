package com.omppulse.app;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.webkit.JavascriptInterface;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

/** Non-secret shell facts: capability marker, system font scale, and light/dark system bar appearance. */
public final class NativeShellMarker {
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
}
