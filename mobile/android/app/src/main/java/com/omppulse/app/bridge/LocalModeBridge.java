package com.omppulse.app.bridge;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import android.webkit.JavascriptInterface;

import androidx.core.app.NotificationManagerCompat;

import com.omppulse.app.NativeConfig;
import com.omppulse.app.NotifyService;
import com.omppulse.app.OmpShellActivity;
import com.omppulse.app.phone.PhoneAccessibilityService;
import com.omppulse.app.runtime.LocalPulseService;
import com.omppulse.app.runtime.LocalRuntime;
import com.omppulse.app.runtime.RuntimeStatus;
import com.omppulse.app.runtime.RuntimeSpec;

import org.json.JSONObject;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;

/**
 * {@code window.OmpLocal}: the run-mode bridge the onboarding UI and the
 * offline page use to pick phone or laptop, install and start the on-device
 * runtime, sign in to a model provider and request the Android permissions
 * the phone agent needs. Contract: web/src/platform/local-mode.ts.
 *
 * INVARIANT: addJavascriptInterface exposes this object to every document the
 * WebView ever shows, including pages a link navigates to. Every method first
 * checks that the current document is one of ours — the bundled app (or its
 * offline page), the on-device daemon in phone mode, or the configured laptop
 * — and otherwise does nothing, returning "{}" / "[]". Methods run on the
 * WebView's JavaBridge thread, so the URL comes from the page's tracked
 * main-frame URL; WebView.getUrl() may only be called on the UI thread.
 */
public final class LocalModeBridge {
    private static final String TAG = "OmpLocalModeBridge";
    private static final String BUNDLED_ASSETS = "file:///android_asset/public/";
    private static final String PREFS = "omp_pulse_shell";
    private static final String KEY_ASKED_NOTIFICATIONS = "asked_post_notifications";
    // The page re-reads access() itself after a request, so these codes need no result handler.
    private static final int REQUEST_STORAGE = 0x4C01;
    private static final int REQUEST_NOTIFICATIONS = 0x4C02;

    /** What each computer's page last said its reader has seen; see {@link #keepSeen}. */
    private static final String SEEN_PREFS = "omp_pulse_seen_chats";
    private static final int MAX_SEEN_CHARS = 64 * 1024;
    private static final String OFFLINE_PREFS = "omp_pulse_offline_chats";
    private static final String SHARED_PREFS = "omp_pulse_shared";
    /** Kept in step with SharedName in web/src/platform/shared.ts. */
    private static final java.util.List<String> SHARED_NAMES = java.util.Arrays.asList("appearance", "computer", "pins", "new-chat", "handover");
    // Of the process: every page of every window reads the same list.
    private static final OtherChats OTHER_CHATS =
            new OtherChats(OtherChats::fetch, android.os.SystemClock::elapsedRealtime);

    /** The page that this object is given to. */
    public interface Host {
        /** Its main-frame URL, from any thread. */
        String trackedPageUrl();

        /** See {@link LocalModeBridge#settled}. */
        void settled();
    }

    private final OmpShellActivity activity;
    private final Host page;
    private ProviderLoopback providerLoopback;
    private final ComputerProbe computerProbe = new ComputerProbe(
            ComputerProbe::fetchOnline, LocalModeBridge::canonicalComputerUrl,
            android.os.SystemClock::elapsedRealtime, ComputerProbe.SWEEP_GAP_MS);

    public LocalModeBridge(OmpShellActivity activity, Host page) {
        this.activity = activity;
        this.page = page;
    }

    /** Release loopback OAuth socket and reachability sweep when the Activity destroys. */
    public void destroy() {
        try { computerProbe.cancel(); } catch (Throwable ignore) {}
        ProviderLoopback loopback = providerLoopback;
        providerLoopback = null;
        if (loopback != null) {
            try { loopback.close(); } catch (Throwable ignore) {}
        }
    }

    @JavascriptInterface
    public String state() {
        if (!trusted()) return "{}";
        try {
            LocalRuntime runtime = LocalRuntime.get(activity);
            RuntimeStatus.Snapshot status = runtime.status();
            RuntimeSpec spec = runtime.spec();
            boolean supported = runtime.isSupported();
            return new JSONObject()
                    .put("mode", runtime.mode().json())
                    .put("supported", supported)
                    .put("installed", runtime.isInstalled())
                    .put("phase", status.phase())
                    .put("message", orNull(status.message()))
                    .put("progress", status.progress())
                    .put("error", orNull(status.error()))
                    .put("appUrl", supported ? runtime.appUrl() : JSONObject.NULL)
                    .put("laptopUrl", orNull(NativeConfig.laptopUrl(activity)))
                    .put("computers", new org.json.JSONArray(NativeConfig.computers(activity)))
                    .put("downloadBytes", spec.downloadBytes())
                    .put("ompVersion", spec.ompVersion())
                    .put("phoneTools", runtime.phoneTools())
                    .toString();
        } catch (Exception e) {
            Log.w(TAG, "state failed", e);
            return "{}";
        }
    }

    /**
     * Persist the run mode and restart the activity, which then loads that
     * mode's document with a matching Capacitor server.url.
     */
    @JavascriptInterface
    public void setMode(String value) {
        if (!trusted()) return;
        LocalRuntime.Mode mode = LocalRuntime.Mode.fromJson(value);
        if (mode == null) return;
        LocalRuntime runtime = LocalRuntime.get(activity);
        if (mode == LocalRuntime.Mode.PHONE && !runtime.isSupported()) return;
        runtime.setMode(mode);
        // The listener streams from the previous mode's daemon with that
        // daemon's token; the restarted activity starts it again in the new scope.
        if (mode == LocalRuntime.Mode.UNSET) ProviderLogin.stop(runtime);
        NotifyService.stop(activity);
        if (mode == LocalRuntime.Mode.PHONE) runtime.prepare();
        else LocalPulseService.stop(activity);
        activity.runOnUiThread(activity::restartForMode);
    }

    /**
     * One step from a scanned or pasted pairing link to a paired computer:
     * saves the laptop address from the link, switches to laptop mode and
     * restarts onto that page with the link's one-use code, which the page
     * redeems at once. Returns {"ok":true} or {"ok":false,"error":"…"}.
     * Typing an address and then a code by hand was the only way before.
     */
    @JavascriptInterface
    public String connectLaptop(String link) {
        if (!trusted()) return "{}";
        try {
            String[] parsed;
            try {
                parsed = NativeConfig.laptopFromPairingLink(link);
            } catch (IllegalArgumentException e) {
                return new JSONObject().put("ok", false).put("error", e.getMessage()).toString();
            }
            NativeConfig.saveLaptopUrl(activity, parsed[0]);
            LocalRuntime.get(activity).setMode(LocalRuntime.Mode.LAPTOP);
            NotifyService.stop(activity);
            LocalPulseService.stop(activity);
            String hash = "#pair=" + parsed[1] + "&connect=1";
            activity.runOnUiThread(() -> activity.restartForMode(hash));
            return new JSONObject().put("ok", true).toString();
        } catch (Exception e) {
            Log.w(TAG, "connectLaptop failed", e);
            return "{\"ok\":false,\"error\":\"Could not connect to that computer.\"}";
        }
    }

    /**
     * Go to a computer this phone already connected to. Its page still holds its own
     * credential, so no pairing is repeated. Unknown URLs are refused. The main window brings
     * that page to the front ({@link OmpShellActivity#showComputer}); from phone mode or a bubble
     * a new main window starts on it.
     */
    @JavascriptInterface
    public String useComputer(String url) {
        return switchTo(url, null);
    }

    /** As {@link #useComputer}, with that computer's chats listed: a choice of the switcher. */
    @JavascriptInterface
    public String openListOn(String url) {
        return switchTo(url, "#list=1");
    }

    /** As {@link #useComputer}, at a new chat. */
    @JavascriptInterface
    public String newChatOn(String url) {
        return switchTo(url, "#new=1");
    }

    /** A finger is on a chat of that computer's: its page may begin to get it. */
    @JavascriptInterface
    public void expectChatOn(String url, String sessionPath) {
        if (trusted() && url != null && sessionPath != null) activity.runOnUiThread(() -> activity.expectChat(url, sessionPath));
    }

    /** The page shows what it was last asked to go to, so the one that somebody came from may leave the screen. */
    @JavascriptInterface
    public void settled() {
        if (trusted()) page.settled();
    }

    /** As {@link #useComputer}, onto one of that computer's chats: a row of the one list. */
    @JavascriptInterface
    public String openChatOn(String url, String sessionPath) {
        if (sessionPath == null || sessionPath.isEmpty()) return "{\"ok\":false,\"error\":\"That chat isn't there any more.\"}";
        return switchTo(url, "#s=" + Uri.encode(sessionPath));
    }

    private String switchTo(String url, String hash) {
        if (!trusted()) return "{}";
        try {
            if (url == null || !NativeConfig.computers(activity).contains(url)) {
                return "{\"ok\":false,\"error\":\"That computer isn't saved on this phone.\"}";
            }
            if (activity.keepsPages()) {
                activity.runOnUiThread(() -> activity.showComputer(url, hash));
                return new JSONObject().put("ok", true).toString();
            }
            NativeConfig.saveLaptopUrl(activity, url);
            LocalRuntime.get(activity).setMode(LocalRuntime.Mode.LAPTOP);
            NotifyService.stop(activity);
            LocalPulseService.stop(activity);
            activity.runOnUiThread(() -> activity.restartForMode(hash));
            return new JSONObject().put("ok", true).toString();
        } catch (Exception e) {
            Log.w(TAG, "switchTo failed", e);
            return "{\"ok\":false,\"error\":\"Couldn't switch to that computer.\"}";
        }
    }

    /**
     * Reachability of the saved computers for the stopped-phone-mode chooser:
     * JSON {url: "checking"|"online"|"offline"}, one entry per saved computer.
     * {@code true} starts or refreshes a bounded background sweep and returns
     * what is known so far; {@code false} cancels it and forgets the answers.
     * Read-only: only this phone's own saved canonical addresses are
     * contacted, with no credential, and nothing here changes the active
     * computer, mode, tokens or list order. Never blocks on the network.
     */
    @JavascriptInterface
    public String computerStatus(boolean active) {
        if (!trusted()) return "{}";
        try {
            if (!active) {
                computerProbe.cancel();
                return "{}";
            }
            JSONObject out = new JSONObject();
            for (java.util.Map.Entry<String, String> entry
                    : computerProbe.refresh(NativeConfig.computers(activity)).entrySet()) {
                out.put(entry.getKey(), entry.getValue());
            }
            return out.toString();
        } catch (Exception e) {
            Log.w(TAG, "computerStatus failed", e);
            return "{}";
        }
    }

    /**
     * The newest chats of the paired computers this page is not from, for the one chat list:
     * JSON {revision, computers: [{url, state, chats, awaiting, seen}]}, where the last three are
     * JSON texts of that computer or null, and state is what {@link OtherChats} calls it. Returns
     * "" when {@code known} is still the revision. Asking starts a background read when the last
     * one is old enough; it never blocks on the network, and a page that stops asking stops it.
     * No credential is part of the answer.
     */
    @JavascriptInterface
    public String otherChats(String known) {
        if (!trusted()) return "";
        try {
            String here = NativeConfig.originOf(page.trackedPageUrl());
            java.util.List<OtherChats.Computer> others = new java.util.ArrayList<>();
            for (String url : NativeConfig.computers(activity)) {
                String origin = NativeConfig.originOf(url);
                if (origin == null || origin.equals(here) || !canonicalComputerUrl(url)) continue;
                String token = com.omppulse.app.TokenStore.getTokenForOrigin(activity, origin);
                if (token != null && !token.isEmpty()) others.add(new OtherChats.Computer(url, origin, token));
            }
            StringBuilder version = new StringBuilder().append(OTHER_CHATS.refresh(others));
            SharedPreferences saved = activity.getSharedPreferences(OFFLINE_PREFS, Context.MODE_PRIVATE);
            java.util.Map<String, String> copies = new java.util.HashMap<>();
            // A switched page can be the first thing loaded after the OS
            // killed Pulse. Never offer another pairing's directory.
            for (OtherChats.Computer computer : others) {
                String key = computer.origin;
                String rows = saved.getString(key, null);
                if (rows != null && (saved.getLong(key + "/until", 0) <= System.currentTimeMillis()
                        || !com.omppulse.app.NativeOutbox.namespace(computer.token).equals(saved.getString(key + "/scope", "")))) {
                    forgetCopies(key);
                    rows = null;
                }
                version.append(':').append(rows == null ? 0 : saved.getLong(key + "/revision", 0));
                if (rows != null) copies.put(key, rows);
            }
            String revision = version.toString();
            // Whoever reads this list may go to one of them.
            java.util.List<String> online = new java.util.ArrayList<>();
            for (OtherChats.Answer answer : OTHER_CHATS.answers()) if (OtherChats.ONLINE.equals(answer.state)) online.add(answer.url);
            if (!online.isEmpty()) activity.runOnUiThread(() -> activity.keepWarm(online));
            if (revision.equals(known)) return "";
            SharedPreferences seen = activity.getSharedPreferences(SEEN_PREFS, Context.MODE_PRIVATE);
            org.json.JSONArray computers = new org.json.JSONArray();
            for (OtherChats.Answer answer : OTHER_CHATS.answers()) {
                String origin = NativeConfig.originOf(answer.url);
                if (OtherChats.UNPAIRED.equals(answer.state) && copies.remove(origin) != null) forgetCopies(origin);
                computers.put(new JSONObject()
                        .put("saved", orNull(copies.get(origin)))
                        .put("url", answer.url)
                        .put("state", answer.state)
                        .put("chats", orNull(answer.chats))
                        .put("awaiting", orNull(answer.awaiting))
                        .put("seen", orNull(seen.getString(NativeConfig.originOf(answer.url), null))));
            }
            return new JSONObject().put("revision", revision).put("computers", computers).toString();
        } catch (Exception e) {
            Log.w(TAG, "otherChats failed", e);
            return "";
        }
    }

    /**
     * What the pages of all computers have in common: how the app looks, which chats the list
     * holds. Each page has the storage of its own computer's address, and to its reader they are
     * one app. A page looks here as it starts and each time it comes to the front. "" when unset.
     */
    @JavascriptInterface
    public String shared(String name) {
        if (!trusted() || name == null) return "";
        return activity.getSharedPreferences(SHARED_PREFS, Context.MODE_PRIVATE).getString(name, "");
    }

    @JavascriptInterface
    public void share(String name, String value) {
        if (!trusted() || name == null || !SHARED_NAMES.contains(name) || value == null || value.length() > MAX_SEEN_CHARS) return;
        activity.getSharedPreferences(SHARED_PREFS, Context.MODE_PRIVATE).edit().putString(name, value).apply();
    }

    /**
     * What the reader has seen of this page's chats (JSON of session path to marker), so that the
     * list on another computer can show which of them have something new. The page keeps its
     * markers in its own origin's storage, where no other computer's page can read them.
     */
    @JavascriptInterface
    public void keepSeen(String markers) {
        if (!trusted() || markers == null || markers.length() > MAX_SEEN_CHARS) return;
        String here = NativeConfig.originOf(page.trackedPageUrl());
        if (here == null) return;
        activity.getSharedPreferences(SEEN_PREFS, Context.MODE_PRIVATE).edit().putString(here, markers).apply();
    }

    /** A saved address is contacted only in the exact form {@link NativeConfig#normalizeLaptopUrl} produces. */
    private static boolean canonicalComputerUrl(String url) {
        try {
            return url != null && url.equals(NativeConfig.normalizeLaptopUrl(url));
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    // Every origin has its own IndexedDB and its own service worker. Only
    // this small index of offline chats needs to cross between WebViews.
    @JavascriptInterface
    public void keepOffline(String namespace, String rows, long expiresAt) {
        if (!trusted() || rows == null || rows.length() > 256 * 1024) return;
        String here = NativeConfig.originOf(page.trackedPageUrl());
        if (here == null) return;
        try {
            String token = com.omppulse.app.TokenStore.getTokenForOrigin(activity, here);
            if (token == null || token.isEmpty() || !com.omppulse.app.NativeOutbox.namespace(token).equals(namespace)) return;
            if (rows.equals("[]") || expiresAt <= System.currentTimeMillis()) {
                forgetCopies(here);
                return;
            }
            SharedPreferences saved = activity.getSharedPreferences(OFFLINE_PREFS, Context.MODE_PRIVATE);
            saved.edit().putString(here, rows)
                    .putString(here + "/scope", namespace)
                    .putLong(here + "/until", Math.min(expiresAt, System.currentTimeMillis() + 7L * 86_400_000))
                    .putLong(here + "/revision", saved.getLong(here + "/revision", 0) + 1).apply();
        } catch (Exception unavailable) {
            Log.w(TAG, "Cannot keep offline chat list");
        }
    }

    private void forgetCopies(String origin) {
        activity.getSharedPreferences(OFFLINE_PREFS, Context.MODE_PRIVATE).edit()
                .remove(origin).remove(origin + "/scope").remove(origin + "/until").remove(origin + "/revision").apply();
    }

    /**
     * Forget a saved computer. Forgetting the one in use while in computer
     * mode restarts onto the next one, or onto the first-run screen when none
     * are left.
     */
    @JavascriptInterface
    public void forgetComputer(String url) {
        if (!trusted() || url == null) return;
        boolean activeChanged = NativeConfig.forgetComputer(activity, url);
        String origin = NativeConfig.originOf(url);
        OTHER_CHATS.forget(origin);
        forgetCopies(origin);
        activity.getSharedPreferences(SEEN_PREFS, Context.MODE_PRIVATE).edit().remove(origin).apply();
        activity.runOnUiThread(() -> activity.forget(url));
        LocalRuntime runtime = LocalRuntime.get(activity);
        if (!activeChanged || runtime.mode() != LocalRuntime.Mode.LAPTOP) return;
        NotifyService.stop(activity);
        if (NativeConfig.laptopUrl(activity) == null) runtime.setMode(LocalRuntime.Mode.UNSET);
        activity.runOnUiThread(activity::restartForMode);
    }

    /** Install or upgrade the runtime if needed, then start it; progress shows in state(). */
    @JavascriptInterface
    public void prepare() {
        if (!trusted()) return;
        LocalRuntime.get(activity).prepare();
    }

    /** Settings › Phone access › "Phone tools for the agent"; state().phoneTools reads it back. */
    @JavascriptInterface
    public void setPhoneTools(boolean on) {
        if (!trusted()) return;
        LocalRuntime.get(activity).setPhoneTools(on);
    }

    @JavascriptInterface
    public void providersStart() {
        if (!trusted()) return;
        ProviderLogin.startProviders(LocalRuntime.get(activity));
    }

    @JavascriptInterface
    public String providersPoll() {
        if (!trusted()) return "{\"running\":false,\"raw\":\"[]\"}";
        return ProviderLogin.pollProviders();
    }

    @JavascriptInterface
    public void loginStart(String providerId) {
        if (!trusted()) return;
        ProviderLogin.start(activity, LocalRuntime.get(activity), providerId);
    }

    @JavascriptInterface
    public void loginInput(String text) {
        if (!trusted()) return;
        ProviderLogin.input(text);
    }

    @JavascriptInterface
    public String loginState() {
        if (!trusted()) return "{}";
        return ProviderLogin.state();
    }

    @JavascriptInterface
    public void loginCancel() {
        if (!trusted()) return;
        ProviderLogin.cancel();
    }

    /** Reserve the browser redirect before opening consent. Only the paired origin can receive it. */
    @JavascriptInterface
    public synchronized String openProviderLoopback(String authorizationUrl, String pairingToken) {
        String origin = NativeConfig.originOf(page.trackedPageUrl());
        if (origin == null || !origin.equals(NativeConfig.originOf(NativeConfig.laptopUrl(activity)))
                || LocalRuntime.get(activity).mode() != LocalRuntime.Mode.LAPTOP) {
            return "Open sign-in from your paired computer in Pulse.";
        }
        closeProviderLoopback();
        try {
            ProviderLoopback loopback = new ProviderLoopback(authorizationUrl);
            providerLoopback = loopback;
            loopback.start(callback -> forwardProviderCallback(origin, pairingToken, callback));
            activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(authorizationUrl)));
            return "";
        } catch (IllegalArgumentException | IOException | ActivityNotFoundException ignored) {
            closeProviderLoopback();
            return "Could not open the browser callback on this phone. Close any other sign-in and try again.";
        }
    }

    @JavascriptInterface
    public synchronized void closeProviderLoopback() {
        if (!trusted()) return;
        if (providerLoopback != null) providerLoopback.close();
        providerLoopback = null;
    }

    private static boolean forwardProviderCallback(String origin, String token, String callback) {
        HttpURLConnection request = null;
        try {
            request = (HttpURLConnection) URI.create(origin + "/api/providers/login/input").toURL().openConnection();
            request.setInstanceFollowRedirects(false);
            request.setConnectTimeout(5_000);
            request.setReadTimeout(6_000);
            request.setRequestMethod("POST");
            request.setRequestProperty("Content-Type", "application/json");
            if (token != null && !token.isEmpty()) request.setRequestProperty("Authorization", "Bearer " + token);
            request.setDoOutput(true);
            byte[] body = ("{\"text\":" + JSONObject.quote(callback) + "}").getBytes(StandardCharsets.UTF_8);
            request.setFixedLengthStreamingMode(body.length);
            try (java.io.OutputStream output = request.getOutputStream()) {
                output.write(body);
            }
            int code = request.getResponseCode();
            return code >= 200 && code < 300;
        } catch (IOException | IllegalArgumentException ignored) {
            // Never log the browser's OAuth code or the device credential.
            return false;
        } finally {
            if (request != null) request.disconnect();
        }
    }

    /** What the phone agent may do: {storage,install,accessibility,battery,notifications}. */
    @JavascriptInterface
    public String access() {
        if (!trusted()) return "{}";
        try {
            return new JSONObject()
                    .put("storage", hasStorage())
                    .put("install", Build.VERSION.SDK_INT < 26
                            || activity.getPackageManager().canRequestPackageInstalls())
                    .put("accessibility", PhoneAccessibilityService.isEnabled(activity))
                    .put("battery", ignoresBatteryOptimizations())
                    .put("notifications", NotificationManagerCompat.from(activity).areNotificationsEnabled())
                    .toString();
        } catch (Exception e) {
            Log.w(TAG, "access failed", e);
            return "{}";
        }
    }

    /** Open the system screen or prompt that grants {@code kind} (see access()). */
    @JavascriptInterface
    public void grant(String kind) {
        if (!trusted() || kind == null) return;
        activity.runOnUiThread(() -> {
            switch (kind) {
                case "storage": grantStorage(); break;
                case "install": grantInstall(); break;
                case "accessibility": launch(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS), null); break;
                case "battery": grantBattery(); break;
                case "notifications": grantNotifications(); break;
                default: break;
            }
        });
    }

    /** Restricted settings and permanently denied permissions need the app's own details page. */
    @JavascriptInterface
    public void openAppSettings() {
        if (!trusted()) return;
        activity.runOnUiThread(() ->
                launch(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri()), null));
    }

    @JavascriptInterface
    public void openNetworkSettings() {
        if (!trusted()) return;
        activity.runOnUiThread(() -> {
            if (trusted()) launch(new Intent(Settings.ACTION_WIRELESS_SETTINGS), null);
        });
    }

    private boolean trusted() {
        String url = page.trackedPageUrl();
        if (url == null) return false;
        if (url.startsWith(BUNDLED_ASSETS)) return true;
        String origin = NativeConfig.originOf(url);
        if (origin == null) return false;
        if (origin.equals(NativeConfig.originOf(NativeConfig.BUNDLED_APP_URL))) return true;
        LocalRuntime runtime = LocalRuntime.get(activity);
        if (runtime.mode() == LocalRuntime.Mode.PHONE && origin.equals(NativeConfig.originOf(runtime.appUrl()))) {
            return true;
        }
        if (origin.equals(NativeConfig.originOf(NativeConfig.laptopUrl(activity)))) {
            return true;
        }
        for (String saved : NativeConfig.computers(activity)) {
            if (origin.equals(NativeConfig.originOf(saved))) return true;
        }
        return false;
    }

    /** The guest reaches /sdcard through the host's view of shared storage. */
    private boolean hasStorage() {
        if (Build.VERSION.SDK_INT >= 30) return Environment.isExternalStorageManager();
        if (Build.VERSION.SDK_INT < 23) return true;
        return activity.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean ignoresBatteryOptimizations() {
        if (Build.VERSION.SDK_INT < 23) return true;
        PowerManager power = (PowerManager) activity.getSystemService(Context.POWER_SERVICE);
        return power != null && power.isIgnoringBatteryOptimizations(activity.getPackageName());
    }

    private Uri packageUri() {
        return Uri.parse("package:" + activity.getPackageName());
    }

    private void grantStorage() {
        if (Build.VERSION.SDK_INT >= 30) {
            // Some OEM builds lack the per-app screen; the list still works.
            launch(new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, packageUri()),
                    new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
        } else if (Build.VERSION.SDK_INT >= 23) {
            activity.requestPermissions(new String[]{
                    Manifest.permission.READ_EXTERNAL_STORAGE,
                    Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQUEST_STORAGE);
        }
    }

    private void grantInstall() {
        if (Build.VERSION.SDK_INT >= 26) {
            launch(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, packageUri()),
                    new Intent(Settings.ACTION_SECURITY_SETTINGS));
        } else {
            launch(new Intent(Settings.ACTION_SECURITY_SETTINGS), null);
        }
    }

    /**
     * Without the exemption Doze suspends the daemon's network and timers while
     * the screen is off, which stalls a running agent.
     */
    private void grantBattery() {
        if (Build.VERSION.SDK_INT < 23) return;
        launch(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri()),
                new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
    }

    /**
     * Android shows the runtime prompt only until the user declines it twice;
     * after that requestPermissions() silently does nothing, so a prompt that
     * was already asked and no longer warrants a rationale goes to settings.
     */
    private void grantNotifications() {
        if (Build.VERSION.SDK_INT >= 33
                && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            boolean asked = com.omppulse.app.NotificationPreferences.askedForPermission(activity);
            if (!asked || activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) {
                com.omppulse.app.NotificationPreferences.markPermissionAsked(activity);
                activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},
                        REQUEST_NOTIFICATIONS);
                return;
            }
        }
        Intent details = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri());
        if (Build.VERSION.SDK_INT >= 26) {
            launch(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName()), details);
        } else {
            launch(details, null);
        }
    }

    private void launch(Intent primary, Intent fallback) {
        try {
            activity.startActivity(primary);
        } catch (ActivityNotFoundException e) {
            if (fallback == null) {
                Log.w(TAG, "no settings screen for " + primary.getAction());
                return;
            }
            try {
                activity.startActivity(fallback);
            } catch (ActivityNotFoundException e2) {
                Log.w(TAG, "no settings screen for " + fallback.getAction());
            }
        }
    }

    private static Object orNull(String value) {
        return value == null ? JSONObject.NULL : value;
    }
}
