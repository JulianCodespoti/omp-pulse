package com.omppulse.app;

import android.app.ActivityManager;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.os.Build;
import android.os.AsyncTask;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.view.inputmethod.InputMethodManager;
import android.webkit.WebView;
import androidx.activity.BackEventCompat;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.fragment.app.Fragment;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;
import com.omppulse.app.runtime.LocalRuntime;


import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * The one Capacitor-backed conversation surface.
 *
 * Main and bubble differ only in what Android does with the Activity window:
 * which theme/task flags the manifest applies, and what an unconsumed Back
 * gesture should do. Everything else — plugin registration, network
 * restoration, downloads, predictive Back and deep links — is owned here, and
 * what belongs to one document by {@link ShellPage}, so both surfaces cannot
 * drift apart again.
 *
 * The run mode, read once per activity instance, picks the document: the
 * bundled app while no mode is chosen, the daemon on this phone once it is
 * ready, or a computer. Changing mode restarts the activity
 * ({@link #restartForMode()}).
 *
 * Going from one computer to another does not. Each has a page of its own
 * ({@link #pages}), kept loaded behind the one in front, so a chat there opens
 * as fast as one here, and a page only ever holds one computer's credential,
 * chats and drafts. The page somebody comes from stays on screen until the
 * other says that it shows what was asked for ({@link #arrived}).
 */
public class OmpShellActivity extends BridgeActivity {
    private static final String TAG = "OmpShellActivity";
    private static final String STATE_PENDING_DEEP_LINK = "com.omppulse.app.pendingDeepLink";

    private static final List<Class<? extends Plugin>> PLUGINS = Arrays.asList(NotifyBridgePlugin.class,
            NativeUpgradePlugin.class, BackNavigationPlugin.class, NativeSpeechPlugin.class, VoiceCallPlugin.class);
    /** The page in front and two behind it. One holds about 60 MB. */
    private static final int MAX_PAGES = 3;
    private static final long NEXT_PAGE_MS = 700;
    /** How long a loaded page has to show what was asked for, and one that has yet to load. */
    private static final long ARRIVAL_MS = 400;
    private static final long LOADING_ARRIVAL_MS = 5_000;
    private static final long FADE_MS = 90;

    static final ShellLifecycle<ShellPage, WebView> SHELLS = new ShellLifecycle<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    /** By app URL, the one longest out of sight first. */
    private final Map<String, ShellPage> pages = new LinkedHashMap<>();
    private ShellPage front;
    /** The page somebody comes from, still on screen over {@link #front}. */
    private ShellPage leaving;
    private long leftAt;
    private final Runnable stopWaiting = () -> {
        Log.i(TAG, "the page in front has not said that it is ready");
        finishArrival();
    };
    /** The bridge that the super class made, and will destroy. */
    private Bridge firstBridge;
    /** Where the page in front is to go once its document can hear it. */
    String pendingDeepLink = null;
    private ConnectivityManager.NetworkCallback networkCallback;
    private ConnectivityManager.NetworkCallback underlayNetworkCallback;
    private volatile Network activeUnderlayNetwork;
    // The system reclaimed the WebView renderer; the shell is rebuilt on next start.
    private boolean rendererGone = false;
    private boolean shellDestroyed;
    private boolean started;
    LocalRuntime.Mode mode;

    /**
     * The page reports its back target before Android starts a gesture. Legacy
     * onBackPressed/KEYCODE_BACK cannot preview and stop dispatching on Android 16.
     */
    private final OnBackPressedCallback webBack = new OnBackPressedCallback(false) {
        @Override
        public void handleOnBackStarted(@NonNull BackEventCompat event) {
            sendBack("start", 0f, event.getSwipeEdge());
        }

        @Override
        public void handleOnBackProgressed(@NonNull BackEventCompat event) {
            sendBack("progress", event.getProgress(), event.getSwipeEdge());
        }

        @Override
        public void handleOnBackCancelled() {
            sendBack("cancel", 0f, BackEventCompat.EDGE_LEFT);
        }

        @Override
        public void handleOnBackPressed() {
            commitBack();
        }
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugins(PLUGINS);
        if (savedInstanceState == null) {
            chooseRunOnIfAsked(getIntent());
            String computer = computerOf(getIntent());
            if (computer != null) useDaemon(computer);
        }
        mode = LocalRuntime.get(this).mode();
        // Before super.onCreate(): the bridge reads this config to decide which
        // origin gets the Capacitor JS bridge. Null keeps the asset config.
        config = NativeConfig.capConfig(this, NativeConfig.serverUrl(this));
        String appUrl = NativeConfig.appUrl(this);
        super.onCreate(savedInstanceState);
        // Android brings back the fragments of the last window; their pages are made anew when needed.
        for (Fragment fragment : getSupportFragmentManager().getFragments()) {
            if (fragment instanceof PageFragment) getSupportFragmentManager().beginTransaction().remove(fragment).commitNowAllowingStateLoss();
        }
        NativeOutbox.initialize(this);
        // Recreation (process death, an unhandled configuration change) and a
        // Recents relaunch hand back the Intent that first created this
        // Activity, not a new tap. Its notification or pairing target was
        // consumed back then; replaying it throws the user into an old chat and
        // re-opens an already answered question. New taps arrive via onNewIntent;
        // one not yet applied when the Activity was torn down is in the saved state.
        if (savedInstanceState != null) {
            pendingDeepLink = savedInstanceState.getString(STATE_PENDING_DEEP_LINK);
        }
        Intent launch = getIntent();
        boolean relaunched = savedInstanceState != null || (launch != null
                && (launch.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0);
        if (!relaunched || reopensLaunchTarget()) {
            handleDeepLinkIntent(launch);
            if (!relaunched && PendingShare.isShareIntent(launch)) {
                PendingShare.ingestAsync(this, launch, this::shareReceived);
            }
        }
        firstBridge = getBridge();
        if (firstBridge != null) {
            front = new ShellPage(this, appUrl, firstBridge, null);
            pages.put(appUrl, front);
            try {
                front.start();
            } catch (Exception e) {
                Log.w(TAG, "webview setup failed", e);
            }
        }
        // Restart the listener from persisted pairing state even when the
        // WebView is cold or its JavaScript bundle has not reached App.tsx yet.
        NotifyService.startIfPaired(this);
        try {
            WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
            // With edge-to-edge on Android 15, adjustResize alone can leave
            // both WebView viewports at full height under the IME. Resize the
            // parent once, using the larger of overlapping insets (not their
            // sum). Consuming them keeps newer WebViews from applying them too.
            View content = findViewById(android.R.id.content);
            ViewCompat.setOnApplyWindowInsetsListener(content, (view, insets) -> {
                Insets safe = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                        | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
            ViewCompat.requestApplyInsets(content);
            getWindow().setStatusBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
            WindowInsetsControllerCompat insetsController =
                    WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
            if (insetsController != null) {
                insetsController.setAppearanceLightStatusBars(false);
                insetsController.setAppearanceLightNavigationBars(false);
            }
        } catch (Exception e) {
            Log.w(TAG, "edge-to-edge setup failed", e);
        }
        // Android 17 back-to-home finishes the Activity. Keep the WebView alive
        // instead; this fallback has lower priority than the page callback.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                onBackUnhandled();
            }
        });
        getOnBackPressedDispatcher().addCallback(this, webBack);
    }

    /** What an unconsumed Back gesture means for this particular window. */
    protected void onBackUnhandled() {
        moveTaskToBack(true);
    }

    /** The transparent system bars show the padded parent, not the WebView, in what the page in front asked for. */
    void showBars(ShellPage page) {
        if (page.lightBars == null) return;
        int color = page.lightBars ? Color.rgb(250, 250, 250) : Color.BLACK;
        page.view.setBackgroundColor(color);
        if (page != front) return;
        findViewById(android.R.id.content).setBackgroundColor(color);
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller == null) return;
        controller.setAppearanceLightStatusBars(page.lightBars);
        controller.setAppearanceLightNavigationBars(page.lightBars);
    }

    /** Whether a relaunched instance re-opens its launch Intent's target; see onCreate. */
    protected boolean reopensLaunchTarget() {
        return false;
    }

    /**
     * Resume what onStop paused. Before this override the WebView kept every
     * JavaScript timer (watchdogs, pollers, tickers) running while nobody could
     * see the page, and with the daemon's wake lock held the phone never slept.
     */
    @Override
    public void onStart() {
        super.onStart();
        started = true;
        if (front != null) SHELLS.start(front);
        PulseWidget.refresh(this);
        if (rendererGone) {
            recreate();
            return;
        }
        WebView view = webView();
        if (view != null) {
            view.resumeTimers();
            view.onResume();
        }
        watchNetwork();
        if (front != null && front.onFallback()) front.retryFallback(front.view, true);
        if (mode == LocalRuntime.Mode.LAPTOP) {
            registerUnderlayNetworkWatcher();
        }
    }

    /**
     * Pause the page's timers once no shell window is visible. Stop rather
     * than pause, so split screen and permission dialogs never freeze a page
     * the user can still see. visibilitychange is an event, not a timer, so
     * the page still reports itself hidden to the daemon.
     */
    @Override
    public void onStop() {
        super.onStop();
        started = false;
        finishArrival();
        if (front != null) SHELLS.stop(front);
        unregisterNetworkReload();
        unregisterUnderlayNetworkWatcher();
        // The page carries the call's audio and keeps it alive with timers.
        if (inCall()) return;
        WebView view = webView();
        if (view != null && !rendererGone) view.onPause();
        pauseHiddenTimers();
    }

    static boolean inCall() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && TelecomCall.active();
    }

    /** Apply the pause that {@link #onStop()} and {@link ShellPage#hide()} left out for a call. */
    static void callEnded() {
        for (WebView view : SHELLS.hiddenViews()) view.onPause();
        pauseHiddenTimers();
    }

    private static void pauseHiddenTimers() {
        WebView view = SHELLS.hiddenTimerView();
        if (view != null) view.pauseTimers();
    }

    /**
     * Run mode changed: start a fresh task so onCreate derives the new
     * Capacitor config and document. Call on the UI thread.
     */
    public void restartForMode() {
        restartForMode(null);
    }

    /**
     * As {@link #restartForMode()}, with {@code hash} (e.g. {@code #pair=CODE})
     * carried into the new mode's first document the way a deep link's
     * fragment is (handleDeepLinkIntent reads only the fragment).
     */
    public void restartForMode(String hash) {
        Intent next = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        if (hash != null && hash.startsWith("#")) next.setData(Uri.parse(NativeConfig.appUrl(this) + hash));
        startActivity(next);
        finish();
    }

    @Override
    public void onWindowFocusChanged(boolean hasWindowFocus) {
        super.onWindowFocusChanged(hasWindowFocus);
        if (!hasWindowFocus) return;
        ShellPage page = front;
        if (page != null) page.view.post(() -> page.clearVisibleConversationNotifications(page.view));
    }

    /** Called by BackNavigationPlugin on the UI thread. */
    void setWebBackEnabled(Bridge from, boolean enabled) {
        for (ShellPage page : pages.values()) {
            if (page.bridge != from) continue;
            page.wantsBack = enabled;
            backChanged(page);
        }
    }

    void backChanged(ShellPage page) {
        if (page == front) webBack.setEnabled(page.wantsBack);
    }

    protected WebView webView() {
        return getBridge() != null ? getBridge().getWebView() : null;
    }

    /**
     * The manifest handles fontScale and density in place so a Samsung font
     * size or screen zoom change does not recreate the Activity and reload the
     * page. WebView follows density itself (AwContents observes the display's
     * DIP scale). Newer WebView releases re-copy fontScale into textZoom on a
     * configuration change, so pin it back to 100 and tell the page to
     * re-read OmpNative.fontScale into its root rem instead.
     */
    @Override
    public void onConfigurationChanged(@NonNull Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        for (ShellPage page : pages.values()) {
            if (page.view.getSettings().getTextZoom() != 100) page.view.getSettings().setTextZoom(100);
            page.dispatch("omp-font-scale");
        }
    }

    private void sendBack(String phase, float progress, int edge) {
        WebView wv = webView();
        if (wv == null) return;
        wv.evaluateJavascript(String.format(Locale.ROOT,
                "window.__ompNativeBack&&window.__ompNativeBack('%s',%.4f,%d)", phase, progress, edge), null);
    }

    /** A lost or reloaded page must never swallow Back. */
    private void commitBack() {
        WebView wv = webView();
        if (wv == null) {
            webBack.setEnabled(false);
            onBackUnhandled();
            return;
        }
        wv.evaluateJavascript(
                "(function(){try{return typeof window.__ompNativeBack==='function'"
                        + "&&window.__ompNativeBack('commit')===true;}catch(e){return false;}})()",
                handled -> {
                    if (!"true".equals(handled)) {
                        webBack.setEnabled(false);
                        onBackUnhandled();
                    }
                });
    }

    /** The app shortcut's action: back to the first-run "where to run" choice. */
    static final String ACTION_CHOOSE_RUN_ON = "com.omppulse.app.CHOOSE_RUN_ON";

    /**
     * Long-press the icon › "Choose where to run" resets the mode to the
     * first-run choice, natively, so a computer page that offers no way out
     * (unpaired, stale, broken) can never trap the app. Nothing is deleted:
     * every computer and its pairing stay saved.
     */
    private boolean chooseRunOnIfAsked(Intent intent) {
        if (intent == null || !ACTION_CHOOSE_RUN_ON.equals(intent.getAction())) return false;
        NotifyService.stop(this);
        LocalRuntime.get(this).setMode(LocalRuntime.Mode.UNSET);
        // Consumed: a recreation must not reset again.
        intent.setAction(Intent.ACTION_MAIN);
        return true;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (chooseRunOnIfAsked(intent)) {
            restartForMode();
            return;
        }
        String computer = computerOf(intent);
        if (computer != null) {
            boolean stay = keepsPages() && NativeConfig.computers(this).contains(computer);
            if (stay) NativeConfig.saveLaptopUrl(this, computer);
            else useDaemon(computer);
            handleDeepLinkIntent(intent);
            if (stay) showComputer(computer, pendingDeepLink);
            else restartForMode(pendingDeepLink);
            return;
        }
        if (PendingShare.isShareIntent(intent)) {
            PendingShare.ingestAsync(this, intent, this::shareReceived);
        }
        handleDeepLinkIntent(intent);
        if (pendingDeepLink != null && front != null) front.applyDeepLink(pendingDeepLink, false);
    }

    private void shareReceived() {
        if (front != null) front.notifyShareReceived();
    }

    /** The daemon whose notification was tapped, or null when it is the one in front or not one of this phone's. */
    private String computerOf(Intent intent) {
        if (intent == null) return null;
        String sessionPath = intent.getStringExtra("sessionPath");
        if (sessionPath == null || sessionPath.isEmpty()) return null;
        NotificationOrigin origin = NotificationOrigin.from(intent);
        if (origin == null || NotifyScope.permits(origin.scopeKey, NotifyInbox.currentScope(this))) return null;
        NotifyScope target = NotifyInbox.resolveScopeForKey(this, origin.scopeKey);
        if (target == null) return null;
        for (String url : NativeConfig.computers(this)) {
            if (target.origin().equals(NativeConfig.originOf(url))) return url;
        }
        String phoneUrl = LocalRuntime.get(this).appUrl();
        return target.origin().equals(NativeConfig.originOf(phoneUrl)) ? phoneUrl : null;
    }

    /** Make a daemon of this phone's the one a new window shows. */
    private void useDaemon(String url) {
        boolean computer = NativeConfig.computers(this).contains(url);
        LocalRuntime.get(this).setMode(computer ? LocalRuntime.Mode.LAPTOP : LocalRuntime.Mode.PHONE);
        if (computer) NativeConfig.saveLaptopUrl(this, url);
        NotifyService.startIfPaired(this);
    }

    // ── A page for every computer ────────────────────────────────────────────

    /** Whether this window goes to another computer by itself. A bubble is one conversation: it leaves that to the main window. */
    protected boolean canKeepPages() {
        return false;
    }

    public boolean keepsPages() {
        return canKeepPages() && mode == LocalRuntime.Mode.LAPTOP && front != null && !rendererGone && !closed();
    }

    boolean closed() {
        return shellDestroyed || isFinishing() || isDestroyed();
    }

    boolean isFront(ShellPage page) {
        return page == front;
    }

    /** A window copy must never include the computer fading out over this one. */
    boolean canCapture(ShellPage page) {
        if (!started || closed() || !isFront(page) || !hasWindowFocus()
                || !page.view.hasWindowFocus() || !page.view.isShown()) return false;
        for (ShellPage other : pages.values()) {
            if (other != page && other.view.isShown()) return false;
        }
        return true;
    }

    private int maxPages() {
        ActivityManager manager = getSystemService(ActivityManager.class);
        return manager != null && manager.isLowRamDevice() ? 1 : MAX_PAGES;
    }

    /** Capacitor makes a further bridge only for a fragment, and that one only while the fragment gets its view. */
    private ShellPage openPage(String url) {
        PageFragment fragment = new PageFragment();
        fragment.appUrl = url;
        for (Class<? extends Plugin> plugin : PLUGINS) fragment.addPlugin(plugin);
        fragment.setConfig(NativeConfig.capConfig(this, url));
        getSupportFragmentManager().beginTransaction().add(android.R.id.content, fragment).commitNowAllowingStateLoss();
        return pages.get(url);
    }

    void adopt(PageFragment fragment) {
        ShellPage page = new ShellPage(this, fragment.appUrl, fragment.getBridge(), fragment);
        pages.put(page.appUrl, page);
        page.hide();
        page.start();
    }

    /** Loads the pages of these computers behind the one in front. They are known to answer. UI thread. */
    public void keepWarm(List<String> urls) {
        if (!started || leaving != null || !keepsPages()) return;
        for (String url : urls) {
            ShellPage page = pages.get(url);
            if (page != null) {
                if (page != front) page.reloadIfFailed();
            } else if (pages.size() < maxPages()) {
                openPage(url);
                // One at a time: making a WebView holds up the UI thread for some frames.
                main.postDelayed(() -> keepWarm(urls), NEXT_PAGE_MS);
                return;
            }
        }
    }

    /** A finger is on a chat of another computer: its page may start to get it. UI thread. */
    public void expectChat(String url, String sessionPath) {
        ShellPage page = pages.get(url);
        if (page != null && page != front && page.loaded()) page.expectChat(sessionPath);
    }

    /** Bring a saved computer's page to the front, at {@code route} (a fragment) when there is one. UI thread. */
    public void showComputer(String url, String route) {
        if (!keepsPages()) return;
        finishArrival();
        ShellPage next = pages.get(url);
        if (next == null) next = openPage(url);
        NativeConfig.saveLaptopUrl(this, url);
        pendingDeepLink = route;
        if (next == front) {
            if (route != null) next.applyDeepLink(route, true);
            return;
        }
        ShellPage last = front;
        if (started) {
            SHELLS.stop(last);
            SHELLS.start(next);
        }
        last.bridge.onPause();
        last.bridge.onStop();
        front = next;
        bridge = next.bridge;
        // The one in front is the last to go when there are too many.
        pages.remove(url);
        pages.put(url, next);
        next.bridge.onStart();
        next.bridge.onResume();
        next.show();
        last.root.bringToFront();
        leaving = last;
        leftAt = SystemClock.uptimeMillis();
        InputMethodManager keyboard = getSystemService(InputMethodManager.class);
        if (keyboard != null) keyboard.hideSoftInputFromWindow(last.view.getWindowToken(), 0);
        backChanged(next);
        showBars(next);
        watchNetwork();
        main.postDelayed(stopWaiting, next.loaded() ? ARRIVAL_MS : LOADING_ARRIVAL_MS);
        if (next.loaded()) {
            if (route != null) next.applyDeepLink(route, true);
            else arrived(next);
        } else {
            next.reloadIfFailed();
        }
        if (!started) finishArrival();
    }

    /** The document of {@code page} can hear where it is to go. */
    void pageLoaded(ShellPage page) {
        if (page != front) return;
        if (pendingDeepLink != null) page.applyDeepLink(pendingDeepLink, false);
        if (leaving == null) return;
        main.removeCallbacks(stopWaiting);
        main.postDelayed(stopWaiting, ARRIVAL_MS);
    }

    /** What a page that is about to load goes to at once. A hash event right after the load can precede its listeners. */
    String pendingRoute(ShellPage page) {
        return page == front && pendingDeepLink != null ? pendingDeepLink : "";
    }

    void routeTaken() {
        pendingDeepLink = null;
    }

    /** {@code page} shows what it was asked for. */
    void arrived(ShellPage page) {
        ShellPage from = leaving;
        if (page != front || from == null) return;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            finishArrival();
            return;
        }
        // It has changed its document; wait until that is also what it draws.
        page.view.postVisualStateCallback(0, new WebView.VisualStateCallback() {
            @Override
            public void onComplete(long requestId) {
                if (leaving == from) finishArrival();
            }
        });
    }

    private void finishArrival() {
        ShellPage from = leaving;
        if (from == null) return;
        leaving = null;
        main.removeCallbacks(stopWaiting);
        Log.i(TAG, "another computer's page is on screen after " + (SystemClock.uptimeMillis() - leftAt) + " ms");
        Runnable hide = () -> {
            from.hide();
            while (pages.size() > maxPages() && !inCall()) drop(pages.values().iterator().next());
        };
        // Nothing is drawn while the window is out of sight, and an animation would wait for its return.
        if (started) from.root.animate().alpha(0f).setDuration(FADE_MS).withLayer().withEndAction(hide).start();
        else hide.run();
        front.view.requestFocus();
        // The listener shows more of the computer in front. Its start reads and writes files.
        AsyncTask.THREAD_POOL_EXECUTOR.execute(() -> NotifyService.startIfPaired(getApplicationContext()));
    }

    private void drop(ShellPage page) {
        pages.remove(page.appUrl);
        page.release();
        if (page.fragment != null) getSupportFragmentManager().beginTransaction().remove(page.fragment).commitNowAllowingStateLoss();
        page.destroyView();
    }

    /** The phone has forgotten this computer. UI thread. */
    public void forget(String url) {
        ShellPage page = pages.get(url);
        if (page != null && page != front && page != leaving) drop(page);
    }

    /** A page behind another is the first thing to give back. */
    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level < TRIM_MEMORY_RUNNING_CRITICAL || level == TRIM_MEMORY_UI_HIDDEN || inCall()) return;
        finishArrival();
        for (ShellPage page : new ArrayList<>(pages.values())) if (page != front) drop(page);
    }

    /**
     * The system reclaimed a page's renderer (low memory, usually while in the
     * background). That WebView can never be used again: destroy it, and rebuild the Activity when
     * it was the one in front, now when visible, otherwise on the next start so a background shell
     * does not respawn the renderer the system just reclaimed.
     */
    void rendererLost(ShellPage page) {
        if (page == leaving) finishArrival();
        if (page != front) {
            drop(page);
            return;
        }
        Log.w(TAG, "WebView renderer reclaimed by the system; rebuilding the shell");
        rendererGone = true;
        unregisterNetworkReload();
        unregisterUnderlayNetworkWatcher();
        page.release();
        page.destroyView();
        if (started) recreate();
    }

    /** Native recovery stays in the trusted page and never replaces pairing credentials. */
    public void openRecoverySettings(String page, java.util.function.Consumer<Boolean> result) {
        if (front == null) result.accept(false);
        else front.openRecoverySettings(page, result);
    }

    @Override
    public void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        // A tap still waiting for its document (mid-load, or for the WebView
        // rebuilt after renderer loss) must outlive this instance.
        if (pendingDeepLink != null) outState.putString(STATE_PENDING_DEEP_LINK, pendingDeepLink);
    }

    @Override
    public void onDestroy() {
        shellDestroyed = true;
        main.removeCallbacksAndMessages(null);
        for (ShellPage page : pages.values()) page.release();
        pauseHiddenTimers();
        unregisterNetworkReload();
        unregisterUnderlayNetworkWatcher();
        // The super class ends the bridge it made, each fragment its own.
        bridge = firstBridge;
        super.onDestroy();
        for (ShellPage page : pages.values()) if (page.fragment != null) page.destroyView();
    }

    private void handleDeepLinkIntent(Intent intent) {
        if (intent == null) return;
        String sessionPath = intent.getStringExtra("sessionPath");
        if (sessionPath == null || sessionPath.isEmpty()) {
            if (intent.getData() != null) {
                String frag = intent.getData().getEncodedFragment();
                // Pairing and session links are both hash routes. Preserve the
                // complete fragment so recovery cannot turn #pair=CODE into a
                // bare session list or drop reqId/kind state.
                if (frag != null && !frag.isEmpty()) {
                    pendingDeepLink = "#" + frag;
                }
            }
            return;
        }
        // A tap on another computer's notification must not point this computer's page at a
        // conversation it does not have; opening the app is all it may do. A tap on this
        // computer's notification marks it read there.
        if (!NotifyInbox.acceptTap(this, intent)) return;
        String reqId = NativeConfig.stringExtra(intent, "reqId");
        String kind = intent.getStringExtra("kind");
        try {
            String enc = URLEncoder.encode(sessionPath, "UTF-8");
            String hash = "#s=" + enc;
            if (reqId != null && !reqId.isEmpty()) hash += "&q=" + URLEncoder.encode(reqId, "UTF-8");
            // needs_input auto-opens the answer sheet (ChatScreen watches the
            // link kind); without this the APK tap lands in chat and the
            // sheet never opens — the browser path already carries &k=.
            if (kind != null && !kind.isEmpty()) hash += "&k=" + URLEncoder.encode(kind, "UTF-8");
            pendingDeepLink = hash;
        } catch (UnsupportedEncodingException e) {
            pendingDeepLink = "#s=" + sessionPath;
        }
    }

    /**
     * Hand a URL to whatever app the system thinks should have it.
     *
     * Used for the APK download: Chrome fetches it and offers to install,
     * which keeps the package installer's own consent flow intact rather than
     * this app trying to side-load. Failure is deliberately silent — there is
     * no useful recovery from "no browser installed", and throwing here would
     * take the WebView down with it.
     */
    void openExternally(String url) {
        try {
            android.content.Intent intent = new android.content.Intent(
                android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url));
            intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Throwable ignore) {
        }
    }

    /** In computer mode, while the page in front is only the fallback for one: a network may bring the app back. */
    void watchNetwork() {
        if (mode == LocalRuntime.Mode.LAPTOP && started && !shellDestroyed && !rendererGone
                && front != null && front.onFallback()) registerNetworkReload();
        else unregisterNetworkReload();
    }

    @SuppressWarnings("deprecation")
    private void registerNetworkReload() {
        if (networkCallback != null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return;
            NetworkRequest req = new NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build();
            // Initial networks did not arrive during this registration. Foreground
            // reconciliation separately covers connectivity restored while stopped.
            ShellLifecycle.NetworkArrivals<Network> arrivals =
                    new ShellLifecycle.NetworkArrivals<>(Arrays.asList(cm.getAllNetworks()));
            ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
                @Override public void onLost(Network network) {
                    arrivals.lost(network);
                }
                @Override public void onAvailable(Network network) {
                    if (!arrivals.available(network)) return;
                    runOnUiThread(() -> {
                        if (networkCallback != this) return;
                        try {
                            front.retryFallback(front.view, false);
                        } catch (Throwable e) { Log.d(TAG, "network reload failed", e); }
                    });
                }
            };
            networkCallback = callback;
            cm.registerNetworkCallback(req, callback);
        } catch (Throwable e) {
            networkCallback = null;
            Log.d(TAG, "network callback failed", e);
        }
    }

    private void unregisterNetworkReload() {
        if (networkCallback == null) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm != null) cm.unregisterNetworkCallback(networkCallback);
        } catch (Throwable ignore) {}
        networkCallback = null;
    }

    /**
     * Watch non-VPN underlay network transitions while visible in laptop mode.
     * Under Tailscale, Wi-Fi <-> 5G handoffs leave tun0 up so browser `online`
     * events never fire and WebSockets stay half-open for 45s. Dispatching
     * `omp-network-changed` tells the web controller to reconnect immediately.
     */
    private void registerUnderlayNetworkWatcher() {
        if (underlayNetworkCallback != null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return;
            NetworkRequest req = new NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                    .build();
            ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) {
                    Network prev = activeUnderlayNetwork;
                    activeUnderlayNetwork = network;
                    if (prev == null || prev.equals(network)) return;
                    runOnUiThread(() -> {
                        if (underlayNetworkCallback != this) return;
                        if (front != null && front.loaded()) front.dispatch("omp-network-changed");
                    });
                }
            };
            underlayNetworkCallback = cb;
            cm.registerNetworkCallback(req, cb);
        } catch (Throwable e) {
            underlayNetworkCallback = null;
            Log.d(TAG, "underlay network watcher failed", e);
        }
    }

    private void unregisterUnderlayNetworkWatcher() {
        if (underlayNetworkCallback == null) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm != null) cm.unregisterNetworkCallback(underlayNetworkCallback);
        } catch (Throwable ignore) {}
        underlayNetworkCallback = null;
        activeUnderlayNetwork = null;
    }
}
