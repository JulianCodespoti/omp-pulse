package com.omppulse.app;

import android.content.Context;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.webkit.GeolocationPermissions;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.annotation.RequiresApi;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.MessageHandler;
import com.getcapacitor.PluginHandle;
import com.omppulse.app.bridge.LocalModeBridge;
import com.omppulse.app.runtime.LocalRuntime;
import com.omppulse.app.runtime.RuntimeStatus;

import org.json.JSONObject;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;

/**
 * One page of the shell: a WebView with its Capacitor bridge, showing the app of one daemon (or the
 * bundled one) from its first load to its end. It owns that document's loading, its fallback while
 * the daemon does not answer, its recovery and the native interfaces it may call.
 *
 * A window holds one page in front ({@link OmpShellActivity}); the main window keeps the pages of
 * other computers loaded behind it. INVARIANT: a page answers for {@link #appUrl} alone. Nothing
 * here asks which computer is current: that changes with a tap, under work still on its way.
 */
final class ShellPage implements LocalModeBridge.Host {
    private static final String TAG = "OmpShellPage";
    /** Between tries to load a page nobody sees. */
    private static final long RETRY_GAP_MS = 15_000;
    private static final String LOCAL_FALLBACK = "file:///android_asset/public/offline.html";
    /** The name that Capacitor's script in the page knows its plugins by. */
    private static final String PLUGINS = "androidBridge";
    /** Shown while the on-device daemon installs or starts; the native waiter updates #m. */
    private static final String STARTING_PAGE = "<!doctype html><html><head>"
            + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"></head>"
            + "<body style=\"background:#000000;color:#9a9aa2;font:15px sans-serif;display:flex;"
            + "height:100vh;margin:0;padding:0 24px;box-sizing:border-box;align-items:center;"
            + "justify-content:center;text-align:center\">"
            + "<div id=\"m\">Starting omp on this phone…</div></body></html>";

    final String appUrl;
    private final AppDocument configuredDocument;
    final Bridge bridge;
    final WebView view;
    /** What is shown and hidden: the view that the WebView was inflated in. */
    final View root;
    /** What hosts the bridge; null for the one that the window made itself. */
    final PageFragment fragment;
    private final OmpShellActivity shell;

    private boolean didFallback = false;
    private long failedAt;
    private ScriptHandler tokenBootstrapScript;
    private ScriptHandler serviceWorkerProbeScript;
    private boolean tokenMigrationRetryStarted = false;
    // True once a configured app document has finished loading, false from the
    // moment the next one starts. A hash route evaluated in between runs in the
    // outgoing (or initial blank) document and is lost with it.
    private boolean documentLoaded = false;
    private boolean documentLoadFailed;
    private long navigationGeneration;
    /** The WebView's renderer died, or the window let the page go. */
    private volatile boolean gone;
    final DocumentGate documents = new DocumentGate();
    private LocalModeBridge localModeBridge;
    private ScriptHandler shellScript;
    private ScriptHandler hideReceiversScript;
    /** The document has a use for Back; see BackNavigationPlugin. */
    boolean wantsBack;
    /** Dark icons in the system bars, or null while the document has not said. */
    Boolean lightBars;

    /** The committed main-frame URL, also read by the document's JavaBridge thread. */
    private volatile String trackedPageUrl;

    ShellPage(OmpShellActivity shell, String appUrl, Bridge bridge, PageFragment fragment) {
        this.shell = shell;
        this.appUrl = appUrl;
        configuredDocument = new AppDocument(appUrl);
        this.bridge = bridge;
        this.fragment = fragment;
        view = bridge.getWebView();
        root = (View) view.getParent();
    }

    /** On screen, and its document knows it. */
    void show() {
        root.animate().cancel();
        root.setAlpha(1f);
        root.setVisibility(View.VISIBLE);
        view.setVisibility(View.VISIBLE);
        view.onResume();
    }

    /**
     * Behind the page in front: laid out for this screen, but nobody looks, so its document holds
     * no connection and draws nothing. A WebView goes by its own visibility, not its parent's, and
     * by whether it is paused. What pauses all timers is the window's to call. A call with omp goes
     * on while somebody looks at another computer: its page is paused as it ends.
     */
    void hide() {
        root.setVisibility(View.INVISIBLE);
        root.setAlpha(1f);
        view.setVisibility(View.INVISIBLE);
        if (!OmpShellActivity.inCall()) view.onPause();
    }

    boolean loaded() {
        return documentLoaded;
    }

    boolean onFallback() {
        return didFallback;
    }

    @Override public void settled() {
        shell.runOnUiThread(() -> shell.arrived(this));
    }

    private void setBack(boolean wanted) {
        wantsBack = wanted;
        shell.backChanged(this);
    }

    void setLightBars(boolean light) {
        lightBars = light;
        shell.showBars(this);
    }

    /**
     * Capacitor offers the app's plugins to the daemon's whole URL. That has a path, so it is no
     * origin: WebView refuses it, and Capacitor falls back to an object that every frame can see.
     * A previewed page could call the plugins. Offer them again, to the origin: its top document
     * is then the only one that they answer.
     */
    private void installPluginBridge() {
        String origin = NativeConfig.originOf(appUrl);
        if (origin != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            bridge.getAllowedOriginRules().clear();
            bridge.getAllowedOriginRules().add(origin);
            WebViewCompat.removeWebMessageListener(view, PLUGINS);
            new MessageHandler(bridge, view, null);
        }
        view.removeJavascriptInterface(PLUGINS);
    }

    /**
     * Android injects the raw objects into every frame, so every method
     * requires a document key. Bind it before any page code can run. Bound
     * arguments live in internal slots, not properties, function source or a
     * later lookup on a mutable prototype. Use named receivers: WebView can
     * discard transient Java objects between document start and commit.
     */
    private void installShellBridge() {
        String origin = NativeConfig.originOf(appUrl);
        if (origin == null || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return;
        String script = "(()=>{if(!(" + NativeConfig.TOP_DOCUMENT + "))return;"
                + "if(!(" + NativeConfig.appDocument(appUrl) + ")&&location.href.split('#')[0]!=="
                + JSONObject.quote(LOCAL_FALLBACK) + ")return;"
                + "const shell=window.OmpShellBridge;"
                + "const key=shell.open('" + documents.bootstrapKey() + "');if(!key)return;"
                + "const expose=(name,api)=>{const facade=Object.create(null);"
                + "for(const k of Object.keys(api)){if(k!=='open'&&k!=='leave')facade[k]=api[k].bind(api,key);}"
                + "Object.defineProperty(window,name,{value:Object.freeze(facade)});};"
                + "expose('OmpNative',shell);expose('OmpLocal',window.OmpLocalBridge);"
                + "const leave=shell.leave.bind(shell,key);"
                + "addEventListener('pagehide',()=>leave(),{once:true,capture:true});})();";
        shellScript = WebViewCompat.addDocumentStartJavaScript(view, script,
                new HashSet<>(Arrays.asList(origin, "file://")));
        // Registered second so the bound functions above already own their
        // receivers. This script carries no key. Never depend on deletion for
        // authorisation: an initial empty frame need not run start scripts.
        hideReceiversScript = WebViewCompat.addDocumentStartJavaScript(view,
                "delete window.OmpShellBridge;delete window.OmpLocalBridge;", Collections.singleton("*"));
        view.addJavascriptInterface(new NativeShellMarker(shell, this), "OmpShellBridge");
        localModeBridge = new LocalModeBridge(shell, this);
        view.addJavascriptInterface(localModeBridge, "OmpLocalBridge");
    }

    /**
     * Hooks everything the document needs to the WebView and loads it. The JavaScript interfaces
     * only reach documents loaded afterwards, and Capacitor began a load as it made the bridge:
     * that one is stopped, and starts again here.
     */
    void start() {
        WebView wv = view;
        OmpShellActivity.SHELLS.attach(this, wv);
        // Black until the page paints; the default WebView paints white.
        wv.setBackgroundColor(Color.BLACK);
        installPluginBridge();
        installShellBridge();
        NativeOutboxBridge.install(shell, wv, appUrl);
        tokenBootstrapScript = NativeConfig.installPairingTokenBootstrap(shell, wv, appUrl);
        serviceWorkerProbeScript = NativeConfig.installServiceWorkerProbe(wv, appUrl);
        WebSettings s = wv.getSettings();
        // LOAD_DEFAULT, not LOAD_NO_CACHE. NO_CACHE was a fix for the
        // legacy root client, whose unhashed index.html/qol.js were
        // served cacheable and stranded the phone on a stale UI. The
        // React client's shell is `no-cache` (revalidated every load)
        // and every bundle is content-hashed `immutable`, so the HTTP
        // cache can no longer serve stale code — while NO_CACHE made
        // every cold launch re-download ~500 KB of unchanged JS, CSS
        // and fonts over the tailnet, and a deploy that changed one
        // chunk re-fetched all of them.
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setDomStorageEnabled(true);
        s.setJavaScriptEnabled(true);
        // The app's Appearance text size times the system font scale
        // (OmpNative.fontScale) is the one source of scale: it sets
        // the root font-size, and every type AND spacing token is
        // rem, so text and its boxes grow together, as sp does in a
        // native app. WebView otherwise copies the system font scale
        // into textZoom, which grows text only, so px-sized controls
        // clip it, and the two scales would compound. Here, not in
        // MainActivity, so the bubble (which shares this shell)
        // renders the same.
        s.setTextZoom(100);
        // Capacitor normally honours an existing Android location grant
        // for any requesting origin. Restrict it to this Pulse document,
        // including the return from a system permission dialog.
        wv.setWebChromeClient(new BridgeWebChromeClient(bridge) {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                long navigation = navigationGeneration;
                if (!allowsLocation(wv, origin)) {
                    callback.invoke(origin, false, false);
                    return;
                }
                super.onGeolocationPermissionsShowPrompt(origin, (request, allowed, retain) ->
                        callback.invoke(origin, allowed && navigation == navigationGeneration
                                && allowsLocation(wv, origin), false));
            }
        });
        injectFallbackClient(wv);
        wv.stopLoading();
        // Include the cold intent in the first document URL. A hash
        // event at onPageFinished can precede React listener setup.
        if (shell.mode == LocalRuntime.Mode.PHONE) {
            loadWhenLocalReady(wv);
        } else {
            load(wv, appUrl + shell.pendingRoute(this));
        }
    }

    /** Tells the document something that it listens for. */
    void dispatch(String event) {
        view.evaluateJavascript("window.dispatchEvent(new Event(" + JSONObject.quote(event) + "))", null);
    }

    /** The chat that somebody is about to open here. */
    void expectChat(String sessionPath) {
        view.evaluateJavascript("window.dispatchEvent(new CustomEvent('omp-chat-expected',{detail:"
                + JSONObject.quote(sessionPath) + "}))", null);
    }

    /** Another try for a page that could not load, now that its computer answers. */
    void reloadIfFailed() {
        if (!didFallback || (!shell.isFront(this) && SystemClock.elapsedRealtime() - failedAt < RETRY_GAP_MS)) return;
        setFallback(false);
        load(view, appUrl + shell.pendingRoute(this));
    }

    /** Before the window lets go of the WebView, dead or alive. */
    void release() {
        gone = true;
        // Its call only: the bubble and the main window each have a page.
        PluginHandle calls = bridge.getPlugin("OmpCall");
        if (calls != null) ((VoiceCallPlugin) calls.getInstance()).pageGone();
        documents.close();
        if (localModeBridge != null) localModeBridge.destroy();
        if (shellScript != null) shellScript.remove();
        if (hideReceiversScript != null) hideReceiversScript.remove();
        // The handles belong to this WebView.
        removeTokenBootstrap();
        removeServiceWorkerProbe();
        NativeOutboxBridge.forgetPage(view);
        OmpShellActivity.SHELLS.destroy(this);
    }

    void destroyView() {
        ViewParent parent = view.getParent();
        if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(view);
        view.destroy();
    }

    /**
     * Phone mode: (re)start the runtime and load the local app once the daemon
     * answers. Installing can take minutes, so there is no deadline here; the
     * runtime reports failures as phase "error", which lands on the offline
     * page and its retry.
     */
    void loadWhenLocalReady(WebView wv) {
        LocalRuntime runtime = LocalRuntime.get(shell);
        // INVARIANT: prepare() leaves a stale "error"/"ready" synchronously, so
        // the first poll below already reflects this attempt.
        runtime.prepare();
        trackedPageUrl = null;
        wv.loadDataWithBaseURL(null, STARTING_PAGE, "text/html", "utf-8", null);
        Thread waiter = new Thread(() -> {
            String shown = null;
            while (!gone && !shell.isDestroyed()) {
                RuntimeStatus.Snapshot status = runtime.status();
                if ("ready".equals(status.phase())) {
                    shell.runOnUiThread(() -> loadLocalApp(wv));
                    return;
                }
                if ("error".equals(status.phase())) {
                    shell.runOnUiThread(() -> showLocalFailure(wv));
                    return;
                }
                String line = status.message() == null || status.message().isEmpty()
                        ? "Starting omp on this phone…" : status.message();
                if (status.progress() >= 0) line += " · " + status.progress() + "%";
                if (!line.equals(shown)) {
                    shown = line;
                    String js = "(function(){var e=document.getElementById('m');if(e)e.textContent="
                            + JSONObject.quote(line) + ";})()";
                    shell.runOnUiThread(() -> wv.evaluateJavascript(js, null));
                }
                try {
                    Thread.sleep(250);
                } catch (InterruptedException e) {
                    return;
                }
            }
        }, "omp-local-wait");
        waiter.setDaemon(true);
        waiter.start();
    }

    private void loadLocalApp(WebView wv) {
        if (gone || shell.isDestroyed()) return;
        // The runtime may have paired the local daemon only just now, after
        // onCreate found no token to bootstrap.
        removeTokenBootstrap();
        tokenMigrationRetryStarted = false;
        tokenBootstrapScript = NativeConfig.installPairingTokenBootstrap(shell, wv, appUrl);
        removeServiceWorkerProbe();
        serviceWorkerProbeScript = NativeConfig.installServiceWorkerProbe(wv, appUrl);
        setFallback(false);
        // claimDaemonPort may have moved the daemon off a port another process
        // holds since onCreate; only a fresh activity rebuilds the Capacitor
        // config for the new authority.
        if (!isConfiguredAppUrl(NativeConfig.appUrl(shell))) {
            shell.restartForMode();
            return;
        }
        load(wv, appUrl + shell.pendingRoute(this));
    }

    private void showLocalFailure(WebView wv) {
        if (gone || shell.isDestroyed()) return;
        setFallback(true);
        load(wv, fallbackUrl(null));
    }

    /**
     * Every navigation the shell itself starts. The tracked URL is set before
     * loading because onPageStarted arrives after the document's inline
     * scripts may already have asked OmpLocal for state.
     */
    private void load(WebView wv, String url) {
        if (!ownsView(wv)) return;
        navigationGeneration++;
        documentLoadFailed = false;
        documentLoaded = false;
        trackedPageUrl = url;
        wv.loadUrl(url);
    }

    void clearVisibleConversationNotifications(WebView view) {
        if (!ownsView(view) || !shell.isFront(this) || !shell.hasWindowFocus() || !view.isShown() || !view.hasWindowFocus()) return;
        String sessionPath = NativeConfig.conversationPathFromTrustedUrl(appUrl, view.getUrl());
        if (sessionPath != null) NotificationHelper.clearConversationNotifications(shell, sessionPath);
    }

    /** False for a late callback of a WebView that this page, or its window, has let go of. */
    private boolean ownsView(WebView candidate) {
        return candidate == view && !gone && !shell.closed();
    }

    private boolean ownsStartedView(WebView view) {
        return ownsView(view) && OmpShellActivity.SHELLS.ownsStartedView(this, view);
    }

    /** Native recovery stays in the trusted page and never replaces pairing credentials. */
    void openRecoverySettings(String page, java.util.function.Consumer<Boolean> result) {
        if ((!page.equals("computer") && !page.equals("diagnostics") && !page.equals("repair-pairing"))
                || !documentLoaded || !isConfiguredAppUrl(view.getUrl())
                || !isConfiguredAppUrl(trackedPageUrl)) {
            result.accept(false);
            return;
        }
        view.evaluateJavascript("!window.dispatchEvent(new CustomEvent('app:open-settings',"
                + "{cancelable:true,detail:{page:" + JSONObject.quote(page) + "}}))",
                accepted -> result.accept("true".equals(accepted)));
    }

    private void removeTokenBootstrap() {
        if (tokenBootstrapScript == null) return;
        try { tokenBootstrapScript.remove(); } catch (Throwable ignored) {}
        tokenBootstrapScript = null;
    }

    private void removeServiceWorkerProbe() {
        if (serviceWorkerProbeScript == null) return;
        try { serviceWorkerProbeScript.remove(); } catch (Throwable ignored) {}
        serviceWorkerProbeScript = null;
    }

    void notifyShareReceived() {
        if (documentLoaded && ownsView(view)) {
            view.evaluateJavascript("window.dispatchEvent(new CustomEvent('omp-share-received'))", null);
        }
    }

    /**
     * Take the document to {@code hash}, or leave that pending until it has loaded. {@code again}:
     * also when it is there already. Somebody who comes from another page may find a list or a
     * sheet over the chat they came for.
     */
    void applyDeepLink(String hash, boolean again) {
        if (hash == null || hash.isEmpty()) return;
        try {
            WebView wv = view;
            // The live document URL, not the url the callback was handed:
            // a fragment redirect between the two must not fool the gate.
            // Until the configured document has finished loading, leave the
            // link pending for onPageFinished: a tap that lands mid-load (cold
            // relaunch after process death, slow tailnet) would otherwise be
            // evaluated in the outgoing document and dropped.
            if (!documentLoaded || !isConfiguredAppUrl(wv.getUrl())) return;
            String js = "(function(h){try{"
                    + "if(" + again + "||window.location.hash!==h){history.replaceState(null,'',window.location.pathname+window.location.search+h);"
                    + "window.dispatchEvent(new HashChangeEvent('hashchange'));}"
                    + "}catch(e){window.location.hash=h;}})( " + JSONObjectEscape(hash) + ")";
            wv.evaluateJavascript(js, result -> wv.post(() -> clearVisibleConversationNotifications(wv)));
            shell.routeTaken();
        } catch (Throwable e) {
            Log.w(TAG, "applyDeepLink failed", e);
            try {
                load(view, appUrl + hash);
            } catch (Throwable ignore) {}
            shell.routeTaken();
        }
    }

    private static String JSONObjectEscape(String s) {
        return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    private void injectFallbackClient(WebView wv) {
        final WebViewClient original = wv.getWebViewClient();
        // A WebView silently ignores a download: an `<a href="...apk" download>`
        // does nothing at all without a DownloadListener. Settings offers exactly
        // that link to install a new build, so the one in-app route to updating
        // the shell was dead and updating it needed a USB cable and adb. Hand
        // any .apk to the system instead, which is also the only way the
        // package installer can be reached without file-provider plumbing.
        wv.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> shell.openExternally(url));
        // The Bridge's own client owns the Capacitor JS bridge and file/permission
        // chrome. Wrap and delegate to it: replacing it raw loses the bridge.
        wv.setWebViewClient(new WebViewClient() {
            // Capacitor serves the bundled app (https://localhost/, the public
            // build's onboarding) from APK assets through this hook. Without it
            // that origin went to the network, failed, and every fresh install
            // landed on offline.html instead of onboarding. Only that origin:
            // for a laptop or the on-device daemon Capacitor would proxy the
            // document through its own HTTP client, which the shell never did.
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (original == null || request == null || request.getUrl() == null) return null;
                if (!sameOrigin(request.getUrl(), android.net.Uri.parse(NativeConfig.BUNDLED_APP_URL))) return null;
                return original.shouldInterceptRequest(view, request);
            }
            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (original != null) {
                    try { original.onReceivedHttpError(view, request, errorResponse); } catch (Throwable ignore) {}
                }
                if (!ownsView(view) || request == null || !request.isForMainFrame() || errorResponse == null) return;
                // A Tailscale Serve or reverse-proxy 502/503/504 (when the host
                // is up but omp-pulse stopped) fires onReceivedHttpError, never
                // onReceivedError. Fall back to offline.html so the user is not
                // stranded on a bare error page and can switch to another machine.
                int status = errorResponse.getStatusCode();
                if (status >= 500 || status == 404) {
                    String url = request.getUrl() == null ? "" : request.getUrl().toString();
                    handleLoadFailure(view, url,
                            "configured app load returned HTTP " + status + ", falling back to bundled assets: ", status);
                }
            }
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (original != null) {
                    try { if (original.shouldOverrideUrlLoading(view, request)) return true; } catch (Throwable ignore) {}
                }
                // Same reasoning as the DownloadListener above: a plain
                // navigation to the APK would otherwise render as bytes in the
                // WebView rather than offering to install.
                android.net.Uri target = request != null ? request.getUrl() : null;
                if (target != null) {
                    String path = target.getPath();
                    if (path != null && path.endsWith(".apk")) {
                        shell.openExternally(target.toString());
                        return true;
                    }
                }
                // Capacitor keeps same-host navigations in the WebView but
                // ignores the port, so another loopback service (a dev server
                // on 127.0.0.1:5173) would replace the chat with no way back.
                if (target != null && request.isForMainFrame() && isHttp(target)
                        && !sameOrigin(target, android.net.Uri.parse(appUrl))) {
                    shell.openExternally(target.toString());
                    return true;
                }
                // Do not track the destination here: the calling document keeps
                // running until the new one commits, and forever if it never
                // does (204, download, window.stop()). onPageStarted and
                // doUpdateVisitedHistory record committed URLs; shell-initiated
                // load() pre-sets its own.
                return false;
            }
            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                if (!ownsView(view)) return;
                if (original != null) {
                    try { original.doUpdateVisitedHistory(view, url, isReload); } catch (Throwable ignore) {}
                }
                trackedPageUrl = url;
                view.post(() -> clearVisibleConversationNotifications(view));
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (!ownsView(view)) return;
                navigationGeneration++;
                documentLoadFailed = false;
                NativeOutboxBridge.pageNavigated(view);
                if (original != null) {
                    try { original.onPageStarted(view, url, favicon); } catch (Throwable ignore) {}
                }
                // A secondary URL check for the already authenticated document.
                trackedPageUrl = url;
                // A new document must not inherit the previous page's back claim.
                setBack(false);
                documentLoaded = false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (!ownsView(view)) return;
                if (original != null) {
                    try { original.onPageFinished(view, url); } catch (Throwable ignore) {}
                }
                // One read of the APK's immutable config, after the original
                // client has run: both the migration script and the deep link
                // are gated on the same fact.
                // An obsolete finish from the failed/outgoing document cannot
                // change fallback state or consume a pending deep link.
                String currentUrl = view.getUrl();
                boolean configured = !documentLoadFailed && isConfiguredAppUrl(url)
                        && isConfiguredAppUrl(currentUrl) && isConfiguredAppUrl(trackedPageUrl);
                boolean fallback = isFallbackUrl(url) && isFallbackUrl(currentUrl)
                        && isFallbackUrl(trackedPageUrl);
                documentLoaded = configured;
                if (configured) {
                    OmpShellActivity.SHELLS.recovered(ShellPage.this);
                    setFallback(false);
                } else if (fallback) {
                    setFallback(true);
                    // The fallback may only have committed after onStart.
                    retryFallback(view, true);
                    if (didFallback) shell.arrived(ShellPage.this);
                }
                if (configured) {
                    removeTokenBootstrap();
                    if (!tokenMigrationRetryStarted) {
                        String migration = NativeConfig.pairingTokenMigrationScript(shell, appUrl);
                        if (migration != null) {
                            tokenMigrationRetryStarted = true;
                            // Reload only once the migration actually ran, so the
                            // reload never precedes the document-start migration.
                            long migrationNavigation = navigationGeneration;
                            view.evaluateJavascript(migration, result -> {
                                if ("true".equals(result) && ownsView(view)) {
                                    view.post(() -> {
                                        if (!ownsView(view) || navigationGeneration != migrationNavigation) return;
                                        String current = view.getUrl();
                                        if (isConfiguredAppUrl(current)) load(view, current);
                                    });
                                }
                            });
                        }
                    }
                }
                // Once per app version and origin, check for an old worker
                // before handing this page a notification or a share. A
                // computer that changed builds (or a phone that last saw an
                // older daemon there) kept serving the cached old client
                // indefinitely: it showed a dead pairing page the new daemon
                // refused. Credentials live in localStorage and TokenStore,
                // which this does not touch.
                if (configured && resetStaleClient(view, url)) return;
                if (configured) finishConfiguredPage(view);
            }
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!ownsView(view)) return;
                if (original != null) {
                    try { original.onReceivedError(view, request, error); } catch (Throwable ignore) {}
                }
                if (request == null || !request.isForMainFrame()) return;
                String url = request.getUrl() == null ? "" : request.getUrl().toString();
                handleLoadFailure(view, url,
                        "configured app load failed, falling back to bundled assets: ", error);
            }
            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                if (!ownsView(view)) return;
                if (original != null) {
                    try { original.onReceivedError(view, errorCode, description, failingUrl); } catch (Throwable ignore) {}
                }
                handleLoadFailure(view, failingUrl,
                        "configured app load failed (legacy), falling back: ", description);
            }
            @Override
            @RequiresApi(Build.VERSION_CODES.O)
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (!ownsView(view)) return true;
                if (original != null) {
                    try { if (original.onRenderProcessGone(view, detail)) return true; } catch (Throwable ignore) {}
                }
                // Unhandled, Android kills the ENTIRE host process — which also
                // terminates NotifyService, LocalPulseService, and any running
                // phone-mode omp turns. Always recover the WebView cleanly.
                if (detail.didCrash()) {
                    Log.e(TAG, "WebView renderer crashed; rebuilding the shell without killing background services");
                }
                shell.rendererLost(ShellPage.this);
                return true;
            }
        });
    }

    /**
     * Every failed configured load falls back, including a Retry from the
     * fallback page itself: a one-shot guard left that retry stranded on the
     * bare WebView error page, which has no Retry and is not file:///, so the
     * network callback would not reload it either.
     */
    private void handleLoadFailure(WebView view, String failedUrl, String logPrefix, Object detail) {
        if (!ownsView(view) || !isConfiguredAppUrl(failedUrl)
                || !isConfiguredAppUrl(trackedPageUrl)) return;
        documentLoadFailed = true;
        documentLoaded = false;
        long failedNavigation = navigationGeneration;
        Log.w(TAG, logPrefix + detail);
        setFallback(true);
        // Resolve the hash now: the error page's onPageFinished can run before
        // this post and consume pendingDeepLink, dropping it from the fallback.
        String target = fallbackUrl(failedUrl);
        view.post(() -> {
            if (ownsView(view) && navigationGeneration == failedNavigation) load(view, target);
        });
    }

    private boolean isConfiguredAppUrl(String url) {
        return configuredDocument.matches(url);
    }

    /**
     * Start the once-per-app-version/origin stale-client check. The JS returns
     * before the async cleanup finishes, so no page-finished work runs here:
     * the polled state reports whether a reload was started, or the callback
     * runs the remaining work itself when it was not.
     *
     * @return true when the async check was started; false when no reset is due.
     */
    private boolean resetStaleClient(WebView view, String url) {
        String origin = NativeConfig.originOf(url);
        if (origin == null) return false;
        android.content.SharedPreferences prefs = shell.getSharedPreferences("omp_pulse_shell", Context.MODE_PRIVATE);
        String key = "client_reset:" + origin;
        int version = BuildConfig.VERSION_CODE;
        if (prefs.getInt(key, -1) == version) return false;
        final long resetNavigation = navigationGeneration;
        final boolean[] settled = {false};
        // Only run on a real app document (never on Chromium's error page, where
        // navigator.serviceWorker is absent and committing client_reset would
        // burn recovery). Never wipe omp-pulse-release-* caches while a worker
        // is still attached: unregister() leaves the current worker controlling
        // this client through location.reload(), so deleting its cache first
        // caused sw.js to reject navigation with net::ERR_FAILED (black screen
        // with the upside-down Android icon). The next worker's activate event
        // prunes superseded release caches once it owns the page. The document
        // start probe records whether an existing worker controlled the
        // navigation: a fresh origin has no controller even if the page
        // registers its first worker before onPageFinished, and that new worker
        // must not be treated as stale (that reloaded the first laptop pairing
        // after its fragment was consumed). A controller alone is not stale:
        // reloading the same release on every APK upgrade took focus out of
        // the editor. Only a running client that can account for the whole
        // origin gets to keep its worker. An old or broken page cannot vouch
        // for it. On failure reload once per WebView session, so a
        // cleanup that keeps failing cannot loop; failures leave client_reset
        // unset so a later document retries.
        view.evaluateJavascript("(function(){try{"
                + "if(!document.getElementById('root')||!navigator.serviceWorker)return 'skip';"
                + "var had=window.__ompHadController;"
                + "if(had===false)return 'done';"
                + "window.__ompReset='pending';"
                + "(async()=>{try{"
                + "let stale=had===true;"
                + "const r=await navigator.serviceWorker.getRegistrations();"
                + "const k=await caches?.keys?.()??[];"
                + "const old=k.filter(n=>!n.startsWith('omp-pulse-release-'));"
                + "if(had===true&&r.length===1&&!old.length&&await window.__ompCurrentClient?.(r[0])===true){"
                + "window.__ompReset='done';return;}"
                + "if(r.length){await Promise.all(r.map(x=>x.unregister()));stale=true;}"
                + "if(old.length){await Promise.all(old.map(x=>caches.delete(x)));stale=true;}"
                + "window.__ompReset=stale?'reload':'done';"
                + "if(stale)location.reload();"
                + "}catch(e){"
                + "let retry=false;"
                + "try{const s=window.sessionStorage;retry=had===true&&!s.getItem('ompResetRetried');"
                + "if(retry)s.setItem('ompResetRetried','1');}catch(_){retry=false;}"
                + "if(retry){window.__ompReset='reload-error';location.reload();}"
                + "else window.__ompReset='error';"
                + "}})();"
                + "return 'started';"
                + "}catch(e){return 'skip';}})()",
                result -> {
                    if (settled[0] || !ownsView(view) || navigationGeneration != resetNavigation) return;
                    if ("\"done\"".equals(result)) {
                        settled[0] = true;
                        prefs.edit().putInt(key, version).apply();
                        finishConfiguredPage(view);
                        return;
                    }
                    if (!"\"started\"".equals(result)) {
                        settled[0] = true;
                        finishConfiguredPage(view);
                        return;
                    }
                    pollStaleReset(view, prefs, key, version, resetNavigation, settled, 0);
                });
        return true;
    }

    private void pollStaleReset(WebView view, android.content.SharedPreferences prefs, String key,
            int version, long resetNavigation, boolean[] settled, int attempts) {
        if (settled[0] || !ownsView(view) || navigationGeneration != resetNavigation) return;
        view.evaluateJavascript("window.__ompReset", result -> {
            if (settled[0] || !ownsView(view) || navigationGeneration != resetNavigation) return;
            if ("\"reload\"".equals(result)) {
                settled[0] = true;
                prefs.edit().putInt(key, version).apply();
                return;
            }
            if ("\"done\"".equals(result)) {
                settled[0] = true;
                prefs.edit().putInt(key, version).apply();
                finishConfiguredPage(view);
                return;
            }
            if ("\"reload-error\"".equals(result)) {
                // The page is reloading to retry cleanup; leave the marker unset.
                settled[0] = true;
                return;
            }
            if ("\"error\"".equals(result) || result == null || "null".equals(result) || attempts >= 100) {
                // Leave client_reset unset so the next document retries cleanup.
                settled[0] = true;
                finishConfiguredPage(view);
                return;
            }
            view.postDelayed(() -> pollStaleReset(view, prefs, key, version, resetNavigation, settled, attempts + 1), 50);
        });
    }

    /** Finish work that must run once the configured document is loaded. */
    private void finishConfiguredPage(WebView view) {
        if (!ownsView(view) || !isConfiguredAppUrl(view.getUrl()) || !isConfiguredAppUrl(trackedPageUrl)) return;
        // Cold-start intents must wait for the actual document, not an 800ms
        // guess that loses targets on a slow connection.
        shell.pageLoaded(this);
        view.post(() -> clearVisibleConversationNotifications(view));
        if (shell.isFront(this) && PendingShare.hasPending()) {
            notifyShareReceived();
        }
    }

    private static boolean isFallbackUrl(String url) {
        return url != null && (url.equals(LOCAL_FALLBACK) || url.startsWith(LOCAL_FALLBACK + "#"));
    }

    /** One retry per foreground return or real network arrival, never per registration. */
    void retryFallback(WebView view, boolean foregroundReturn) {
        if (shell.mode != LocalRuntime.Mode.LAPTOP || !didFallback || !ownsStartedView(view)) return;
        String currentUrl = view.getUrl();
        boolean fallback = isFallbackUrl(currentUrl) && isFallbackUrl(trackedPageUrl);
        if (foregroundReturn) {
            if (!OmpShellActivity.SHELLS.claimForegroundRetry(this, view, fallback)) return;
        } else if (!fallback) {
            return;
        }
        OmpShellActivity.SHELLS.recovered(this);
        // Invalidate this registration before loading. A failed retry registers
        // a fresh snapshot, whose initial onAvailable callbacks cannot loop.
        setFallback(false);
        String hash = fallbackHash(currentUrl);
        Log.i(TAG, "retrying configured app URL after foreground/network restoration");
        load(view, appUrl + hash);
    }

    private static boolean isHttp(android.net.Uri u) {
        String s = u.getScheme();
        return "http".equalsIgnoreCase(s) || "https".equalsIgnoreCase(s);
    }

    private boolean allowsLocation(WebView view, String origin) {
        if (origin == null || !ownsStartedView(view) || view.getUrl() == null) return false;
        Uri configured = Uri.parse(appUrl);
        return isHttp(configured) && sameOrigin(Uri.parse(origin), configured)
                && sameOrigin(Uri.parse(view.getUrl()), configured);
    }

    private static boolean sameOrigin(android.net.Uri a, android.net.Uri b) {
        return a.getScheme() != null && a.getScheme().equalsIgnoreCase(b.getScheme())
                && a.getHost() != null && a.getHost().equalsIgnoreCase(b.getHost())
                && effectivePort(a) == effectivePort(b);
    }

    private static int effectivePort(android.net.Uri u) {
        if (u.getPort() != -1) return u.getPort();
        return "https".equalsIgnoreCase(u.getScheme()) ? 443 : 80;
    }

    private String fallbackUrl(String failedUrl) {
        String hash = fallbackHash(failedUrl);
        return hash.isEmpty() ? LOCAL_FALLBACK : LOCAL_FALLBACK + hash;
    }

    private String fallbackHash(String failedUrl) {
        String hash = shell.isFront(this) ? shell.pendingDeepLink : null;
        if (hash == null || hash.isEmpty()) {
            try {
                android.net.Uri uri = failedUrl == null ? null : android.net.Uri.parse(failedUrl);
                String fragment = uri == null ? null : uri.getEncodedFragment();
                if (fragment != null && !fragment.isEmpty()) hash = "#" + fragment;
            } catch (Throwable ignored) {}
        }
        return hash == null ? "" : hash;
    }

    /** Whether the fallback page stands in for the app; the window then waits for the network (see watchNetwork). */
    private void setFallback(boolean fallback) {
        didFallback = fallback;
        if (fallback) failedAt = SystemClock.elapsedRealtime();
        shell.watchNetwork();
    }

    @Override public String trustedUrl(String document) {
        String url = trackedPageUrl;
        return documents.owns(document) && (isConfiguredAppUrl(url) || isFallbackUrl(url)) ? url : null;
    }
}
