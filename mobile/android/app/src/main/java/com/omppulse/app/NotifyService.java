package com.omppulse.app;

import android.app.ActivityManager;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;

import androidx.core.app.ServiceCompat;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Foreground service that holds a long-lived SSE connection to
 * {@code /api/notify/stream}. Auth via {@code Authorization: Bearer <token>}
 * and {@code Last-Event-ID} for replay. Reconnects with bounded exponential
 * backoff and treats ~60s without a byte (server pings every 25s) as dead,
 * via the socket read timeout. Stops itself while unpaired; pairing starts it.
 *
 * INVARIANT: event IDs and replay are handled once, by {@link NotifyStreamSession}, against the
 * position kept for this connection's own computer and pairing ({@link NotifyScope}); per-event and
 * per-chat preferences are applied at the notification boundary after the server gate. The scope is
 * captured when a connection opens and every effect is fenced against it, so a computer switch
 * cannot let this stream act for the next computer, or the next computer's stream for this one.
 *
 * The shared endpoint is configured as a Tailscale address. Android routes that
 * address through its configured network stack; this service uses no alternate
 * endpoint or cloud push fallback.
 *
 * Foreground type: {@code remoteMessaging} on API 34+ for cross-device
 * messaging; older Android versions use {@code dataSync}. The declared type
 * and the type passed to {@code startForeground} must match or the system
 * throws at runtime.
 */
public class NotifyService extends Service {
    private static final String TAG = "OmpNotifyService";

    public static final String ACTION_LISTEN = "com.omppulse.app.action.LISTEN";
    public static final String ACTION_STOP = "com.omppulse.app.action.STOP";

    // ?inbox=1 asks a computer that has the shared notification inbox for its versioned events
    // (snapshot / notify / state); one that does not ignores it and streams as it always did.
    private static final String STREAM_PATH = "/api/notify/stream?inbox=1";

    // A read that sees no byte for this long throws SocketTimeoutException into
    // the ordinary failure-and-backoff path. It replaced a 15 s Handler watchdog
    // that woke the app four times a minute for the whole service lifetime.
    private static final int PING_TIMEOUT_MS = 60_000;
    // Server pings every 25 s (src/server/http.rs notify_stream).
    private static final long SCREEN_ON_FRESH_MS = 35_000;

    // Native notification settings read these health indicators without binding.
    // Connection state and delivery errors describe this process only.
    // They are intentionally not persisted or treated as a delivery guarantee.

    public static volatile boolean sAlive = false;
    public static volatile boolean sConnected = false;
    public static volatile long sLastEventAt = 0L;
    public static volatile String sLastError = null;
    public static volatile int sLastHttpStatus = 0;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Random jitter = new Random();

    private volatile Thread sseThread;
    private volatile HttpURLConnection currentConn;
    private final AtomicBoolean shouldRun = new AtomicBoolean(true);
    private volatile long lastEventMillis = 0L;
    // The computer and pairing the primary loop is connecting for.
    private volatile NotifyScope activeScope;
    // A secondary stream never posts progress. All changes, including a
    // reconnect's stale-row cleanup, are serialised with service shutdown.
    private final Set<String> runningTurns = new HashSet<>();
    private String progressScope;
    private ProgressSnapshot pendingSnapshot;
    // Newest onStartCommand id; a start that arrives after it keeps the
    // service alive when the unpaired loop asks to stop.
    private int latestStartId;

    private ConnectivityManager.NetworkCallback networkCallback;
    private ConnectivityManager.NetworkCallback underlayCallback;
    // The default network the stream last moved to; written only by the
    // connectivity callback thread after registration.
    private volatile Network defaultNetwork;
    // The non-VPN underlay network (Wi-Fi / cellular) so Tailscale handoffs
    // where tun0 stays default still trigger immediate reconnects.
    private volatile Network underlayNetwork;
    private volatile String underlayFingerprint;
    private BroadcastReceiver screenReceiver;

    // Background SSE listeners for paired computers other than the active one,
    // keyed by origin. Capped so large histories never fan out unbounded sockets.
    private static final int MAX_SECONDARY_STREAMS = 4;
    private final Map<String, SecondaryStream> secondaryStreams = new ConcurrentHashMap<>();


    @Override public void onCreate() {
        super.onCreate();
        sAlive = true;
        NotificationHelper.ensureChannels(this);
        // The stream position is loaded per connection, for the scope it connects to.
        lastEventMillis = SystemClock.elapsedRealtime();
        sLastEventAt = 0L;
        registerNetworkAndScreenListeners();
        NotificationActionReceiver.retryPending(this);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        latestStartId = startId;
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action) || !NotificationPreferences.isBackgroundEnabled(this) || !hasDaemon(this)) {
            return stopStartRequest();
        }

        // Must be foreground immediately — Android enforces a short start deadline.
        if (!startAsForeground()) return START_NOT_STICKY;
        if (sseThread == null || !sseThread.isAlive()) {
            startSseThread();
        } else if (ACTION_LISTEN.equals(action)) {
            // The app was opened, another computer came in front, or a pairing changed.
            reconnectNow("asked");
        }
        syncSecondaryStreams();
        return START_STICKY;
    }

    @Override public void onDestroy() {
        shouldRun.set(false);
        sAlive = false;
        sConnected = false;
        unregisterNetworkAndScreenListeners();
        stopSecondaryStreams();
        closeCurrentConn();
        if (sseThread != null) {
            sseThread.interrupt();
            sseThread = null;
        }
        // A turn announced by a stream that is gone has no one left to end it.
        clearProgress();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    private void startSseThread() {
        shouldRun.set(true);
        Thread thread = new Thread(this::sseLoop, "omp-sse");
        thread.setDaemon(true);
        sseThread = thread;
        thread.start();
    }

    // ---- foreground ----

    private boolean foreground;

    private boolean startAsForeground() {
        // Promotion belongs to this service instance, not each LISTEN. On a
        // fresh start or if Android removed the notice we still promote at once.
        if (foreground && NotificationHelper.foregroundActive(this)) return true;
        Notification n = NotificationHelper.buildForegroundNotification(this);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                // Cross-device conversation continuity, not a bounded file sync.
                // dataSync is capped at six background hours/day on Android 15+.
                int type = Build.VERSION.SDK_INT >= 34
                        ? ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
                        : ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
                ServiceCompat.startForeground(this, NotificationHelper.FG_ID, n, type);
            } else {
                startForeground(NotificationHelper.FG_ID, n);
            }
            foreground = true;
            return true;
        } catch (Throwable e) {
            sLastError = "Could not start foreground service: " + e.getClass().getSimpleName();
            Log.e(TAG, "startForeground failed", e);
            stopSelf();
            return false;
        }
    }

    /**
     * Declines a start request. On API 26+ every start is a foreground start:
     * {@link #startIfPaired} uses startForegroundService, and the system
     * requires startForeground() before such a service stops, else it throws
     * ForegroundServiceDidNotStartInTimeException / RemoteServiceException
     * ("did not then call Service.startForeground()") and kills the app.
     * Android 12+ defers showing the notification, so the brief foreground
     * period is normally invisible.
     */
    private int stopStartRequest() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && startAsForeground()) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            foreground = false;
        }
        stopSelf();
        return START_NOT_STICKY;
    }

    // ---- live turn status ----
    // The daemon sends running turns first, before inbox replay or a ping.
    // Keep matching rows (and their chronometers) in place. With no backlog
    // the next frame may be 25 s away, so give only unmatched rows a short
    // grace period. This is a one-shot, non-waking callback, not a heartbeat.
    private final class ProgressSnapshot implements Runnable {
        final Set<String> missing = new HashSet<>(runningTurns);

        @Override public void run() {
            synchronized (NotifyService.this) {
                if (pendingSnapshot == this) finishProgressSnapshot();
            }
        }
    }

    private void discardSnapshot() {
        if (pendingSnapshot == null) return;
        mainHandler.removeCallbacks(pendingSnapshot);
        pendingSnapshot = null;
    }

    private synchronized void clearProgress() {
        discardSnapshot();
        runningTurns.clear();
        NotificationHelper.cancelAllProgress(this);
    }

    private synchronized void onStreamOpened() {
        if (!shouldRun.get()) return;
        String key = activeScope.key();
        discardSnapshot();
        if (!key.equals(progressScope)) {
            progressScope = key;
            boolean changed = !runningTurns.isEmpty();
            clearProgress();
            if (changed) PulseWidget.refresh(getApplicationContext());
        } else if (!runningTurns.isEmpty()) {
            pendingSnapshot = new ProgressSnapshot();
            mainHandler.postDelayed(pendingSnapshot, 1000L);
        }
        // Reaching the computer is the moment to tell it what was read or dismissed while away.
        NotifyInbox.flushAsync(this);
    }

    private synchronized void finishProgressSnapshot() {
        if (pendingSnapshot == null) return;
        Set<String> missing = pendingSnapshot.missing;
        discardSnapshot();
        for (String tag : missing) NotificationHelper.cancelProgress(this, tag);
        if (runningTurns.removeAll(missing)) PulseWidget.refresh(getApplicationContext());
    }

    /** Only real starts and ends need to refresh the home-screen widget. */
    private synchronized void onProgressEvent(NotifyScope scope, JSONObject payload) {
        if (!shouldRun.get()) return;
        String tag = NotificationHelper.progressTag(payload);
        if (tag == null) return;
        if (pendingSnapshot != null && pendingSnapshot.missing.remove(tag)
                && pendingSnapshot.missing.isEmpty()) discardSnapshot();
        NotificationHelper.postProgress(this, payload, scope, tag);
        boolean ended = "progress_end".equals(payload.optString("kind"));
        if (ended ? runningTurns.remove(tag) : runningTurns.add(tag)) {
            PulseWidget.refresh(getApplicationContext());
        }
    }

    /**
     * Another screen points at a conversation. Android lets a service open one only while the app
     * is on screen or may appear on top of others, and otherwise drops the start without a word.
     * Then a notification puts the conversation one tap away. A computer may point at a
     * conversation that another paired computer has.
     */
    private void onShowEvent(NotifyScope scope, JSONObject payload) {
        String path = payload.optString("sessionPath", "");
        String computer = payload.optString("computer", "");
        NotifyScope owner = computer.isEmpty() ? scope
                : NotifyScope.of(computer, TokenStore.getTokenForOrigin(this, NativeConfig.originOf(computer)));
        if (path.isEmpty() || owner == null) return;
        NotificationOrigin origin = new NotificationOrigin(owner.key(), null, null);
        ActivityManager.RunningAppProcessInfo app = new ActivityManager.RunningAppProcessInfo();
        ActivityManager.getMyMemoryState(app);
        boolean allowed = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                || app.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
                || Settings.canDrawOverlays(this);
        String how = "offered";
        if (allowed) {
            startActivity(NotificationHelper.conversationIntent(this, path, origin)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            KeyguardManager keyguard = getSystemService(KeyguardManager.class);
            how = keyguard != null && keyguard.isKeyguardLocked() ? "locked" : "opened";
        } else {
            NotificationHelper.offerConversation(this, path, payload.optString("title", ""), origin);
        }
        NotifyInbox.answerShow(scope, payload.optLong("id"), how);
    }

    // ---- SSE loop ----

    /**
     * The computer and pairing to stream for, or null when there is none to serve (unpaired, or
     * stopped). Address and credential are read as one pair.
     */
    private NotifyScope currentScope() {
        return NotifyInbox.currentScope(this);
    }

    /** The connection's view of its computer, resuming from its own stored position. */
    private NotifyStreamSession newSession(NotifyScope scope) {
        NotifyStreamSession session = new NotifyStreamSession(scope, NotifyInbox.store(this), new InboxHost());
        // A position saved before positions were kept per computer belongs to the computer the
        // phone served then, which is the one it serves now only if the scope has not moved on.
        if (session.cursor() == null && NotifyScope.permits(scope.key(), currentScope())) {
            session.adoptLegacyCursor(TokenStore.takeLastEventId(this));
        }
        return session;
    }

    /**
     * The session's hands. Every call is fenced by the session first; a connection that outlives
     * its scope acts on nothing.
     */
    private final class InboxHost implements NotifyStreamSession.Host {
        @Override public boolean current(NotifyScope scope) {
            return shouldRun.get() && scope.equals(currentScope());
        }

        @Override public void post(NotifyScope scope, JSONObject payload) {
            NotificationHelper.postFromPayload(NotifyService.this, payload, scope);
        }

        @Override public void cancel(NotifyScope scope, String daemonId, Set<String> ids) {
            NotificationHelper.cancelInboxNotifications(NotifyService.this, scope.key(), daemonId, ids);
        }

        @Override public void progress(NotifyScope scope, JSONObject payload) {
            onProgressEvent(scope, payload);
        }

        @Override public void show(NotifyScope scope, JSONObject payload) {
            onShowEvent(scope, payload);
        }

        @Override public void rejected(String event, Throwable error) {
            // Never log the payload: it carries conversation content.
            Log.w(TAG, "notify event failed: " + event, error);
        }
    }

    private void sseLoop() {
        NotifyReconnectBackoff backoff = new NotifyReconnectBackoff();
        while (shouldRun.get()) {
            Thread.interrupted();
            NotifyScope scope = currentScope();
            if (scope == null) {
                // Unpaired, or the pairing was cleared under a running service.
                // This used to sleep 5 s and poll forever, waking an unpaired
                // phone for nothing. Every way a token arrives (setToken, boot,
                // launch and settings) starts the
                // service again with it.
                Log.i(TAG, "no token, stopping until paired");
                final Thread exiting = Thread.currentThread();
                mainHandler.post(() -> stopWithoutToken(exiting));
                break;
            }

            HttpURLConnection conn = null;
            try {
                activeScope = scope;
                NotifyStreamSession session = newSession(scope);
                URL url = new URL(scope.apiBase() + STREAM_PATH);
                conn = (HttpURLConnection) url.openConnection();
                currentConn = conn;
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Accept", "text/event-stream");
                conn.setRequestProperty("Cache-Control", "no-cache");
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("Authorization", "Bearer " + scope.token());
                String cursor = session.cursor();
                if (cursor != null && !cursor.isEmpty()) {
                    conn.setRequestProperty("Last-Event-ID", cursor);
                }
                conn.setConnectTimeout(15_000);
                conn.setReadTimeout(PING_TIMEOUT_MS);
                conn.setUseCaches(false);
                conn.setRequestProperty("X-Requested-With", "omp-pulse-android");
                int code = conn.getResponseCode();
                sLastHttpStatus = code;
                if (code == 401 || code == 403) {
                    Log.w(TAG, "auth failed http=" + code + " token may be invalid, backoff");
                    // Keep the failure readable in native notification settings.
                    sLastError = code == 401 ? "Pairing was rejected." : "Notification access was refused.";
                    // Don't clear token — user may re-pair; just back off longer.
                    sleepWithJitter(backoff.delayMs());
                    backoff.recordFailure();
                    continue;
                }
                if (code != 200) {
                    Log.w(TAG, "stream http=" + code + " backoff=" + backoff.delayMs());
                    sLastError = "server returned HTTP " + code;
                    // Drain error body so connection can be reused/closed cleanly
                    try { InputStream es = conn.getErrorStream(); if (es != null) es.close(); } catch (Throwable ignore) {}
                    sleepWithJitter(backoff.delayMs());
                    backoff.recordFailure();
                    continue;
                }

                // HTTP success alone is not a healthy stream: repeated early
                // EOF/body failures must retain the capped retry progression.
                lastEventMillis = SystemClock.elapsedRealtime();
                backoff.streamOpened(lastEventMillis);
                sConnected = true;
                sLastError = null;
                onStreamOpened();
                try (InputStream is = conn.getInputStream();
                     BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                    parseSse(br, backoff, session);
                }

                // parseSse returned (EOF / server closed) — reconnect with backoff
                if (!shouldRun.get()) break;
                Log.i(TAG, "stream closed by server, reconnecting");
                sleepWithJitter(backoff.delayMs());
                backoff.recordFailure();
            } catch (InterruptedException ie) {
                if (!shouldRun.get()) break;
                Thread.interrupted();
                Log.i(TAG, "SSE reconnect requested");
            } catch (Throwable e) {
                if (!shouldRun.get()) break;
                if (Thread.interrupted()) {
                    Log.i(TAG, "SSE reconnect requested after transport interruption");
                    continue;
                }
                Log.w(TAG, "sse error: " + e.getMessage() + " backoff=" + backoff.delayMs());
                // WHY: mirror lastError for getStatus() — trimmed to stay readable in UI.
                String msg = e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage());
                if (msg.length() > 120) msg = msg.substring(0, 120);
                sLastError = msg;
                sleepWithJitter(backoff.delayMs());
                backoff.recordFailure();
            } finally {
                sConnected = false;
                if (conn != null) {
                    try { conn.disconnect(); } catch (Throwable ignore) {}
                    if (currentConn == conn) currentConn = null;
                }
            }
        }
        Log.i(TAG, "sseLoop exited");
    }

    /**
     * Runs on the main thread, so it is ordered against onStartCommand: a token
     * delivered while the loop was exiting (its reconnectNow found the thread
     * still alive) restarts the loop here instead of being lost.
     */
    private void stopWithoutToken(Thread exited) {
        if (!shouldRun.get() || sseThread != exited) return;
        if (currentScope() != null) {
            startSseThread();
            return;
        }
        sseThread = null;
        stopSelfResult(latestStartId);
    }
    /**
     * Minimal SSE parser per https://html.spec.whatwg.org/multipage/server-sent-events.html
     * Handles {@code id:}, {@code event:}, {@code data:} lines, blank-line
     * dispatch, and comment lines starting with {@code :}. {@code retry:} is
     * ignored (we use our own backoff). Every completed envelope refreshes
     * liveness; only data-bearing envelopes dispatch.
     */
    private void parseSse(BufferedReader br, NotifyReconnectBackoff backoff, NotifyStreamSession session) throws Exception {
        String line;
        String curId = null;
        String curEvent = null;
        StringBuilder curData = new StringBuilder();

        while (shouldRun.get() && (line = br.readLine()) != null) {
            if (line.isEmpty()) {
                // Any completed envelope proves the stream is alive, even a
                // keepalive that carries no data.
                lastEventMillis = SystemClock.elapsedRealtime();
                sLastEventAt = lastEventMillis;
                // Only a data-bearing envelope is dispatched.
                if (curData.length() > 0) {
                    String data = curData.toString();
                    // Strip trailing newline added during accumulation
                    if (data.endsWith("\n")) data = data.substring(0, data.length() - 1);
                    if (dispatchEvent(session, curId, curEvent, data)) {
                        backoff.observedLiveness(lastEventMillis);
                    }
                    // The computer changed under this stream: whatever it still sends is for a
                    // scope the phone no longer serves. Reconnect for the current one.
                    if (session.stale()) throw new InterruptedException("notification scope changed");
                }
                curId = null; curEvent = null; curData.setLength(0);
                continue;
            }
            if (line.startsWith(":")) {
                // comment / keepalive — also treat as liveness
                lastEventMillis = SystemClock.elapsedRealtime();
                sLastEventAt = lastEventMillis;
                backoff.observedLiveness(lastEventMillis);
                continue;
            }
            int colon = line.indexOf(':');
            String field, value;
            if (colon == -1) { field = line; value = ""; }
            else {
                field = line.substring(0, colon);
                value = line.substring(colon + 1);
                if (value.startsWith(" ")) value = value.substring(1);
            }
            switch (field) {
                case "id": curId = value; break;
                case "event": curEvent = value; break;
                case "data":
                    curData.append(value).append("\n");
                    break;
                case "retry": break; // ignore
                default: break;
            }
        }
    }

    private boolean dispatchEvent(NotifyStreamSession session, String id, String event, String data) {
        lastEventMillis = SystemClock.elapsedRealtime();
        sLastEventAt = lastEventMillis;
        // Which events mean what, and the stream position they move, is the session's business.
        // Parsing proves transport health even if local posting is suppressed or fails; it does not
        // claim that Android delivered a notification.
        boolean valid = session.accept(id, event, data);
        if (!session.stale() && !"progress".equals(event)) finishProgressSnapshot();
        return valid;
    }

    /**
     * Sleep for the backoff window, absorbing interruption here rather than
     * forcing every call site to catch it. Explicit reconnect triggers wake
     * this thread by interruption, so it must return promptly
     * and leave the flag set, not propagate out of the connect loop.
     */
    private void sleepWithJitter(long baseMs) {
        long ms = baseMs + jitter.nextInt(700); // 0-700ms jitter
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            // Restore the flag so the loop's shouldRun check and any blocking
            // call below still observe that a reconnect was requested.
            Thread.currentThread().interrupt();
        }
    }

    private void reconnectNow(String reason) {
        Log.i(TAG, "reconnectNow: " + reason);
        closeCurrentConn();
        if (sseThread != null) sseThread.interrupt();
    }

    private void closeCurrentConn() {
        HttpURLConnection c = currentConn;
        if (c != null) {
            try { c.disconnect(); } catch (Throwable ignore) {}
            currentConn = null;
        }
    }

    // ---- network / screen listeners — reasonable best-effort against Doze ----

    private void registerNetworkAndScreenListeners() {
        // Follow the app's default network only, the one HttpURLConnection
        // uses (Tailscale's VPN while it is up). A callback for every
        // Internet-capable network fired onAvailable for each of them (and on
        // registration), and every one tore down a working stream.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) {
                    // registerDefaultNetworkCallback reports the current default
                    // at once; seeding it here makes that first report a no-op.
                    defaultNetwork = cm.getActiveNetwork();
                    networkCallback = new ConnectivityManager.NetworkCallback() {
                        @Override public void onAvailable(Network network) {
                            if (network.equals(defaultNetwork)) return;
                            // The system terminates sockets left on the old
                            // default later; move the stream now.
                            defaultNetwork = network;
                            NativeOutbox.wake();
                            reconnectNow("default-network-changed");
                            reconnectSecondaryStreams("default-network-changed");
                        }
                        // For a default-network callback this means the network
                        // stopped being the default; a later onAvailable names
                        // the replacement, if any.
                        @Override public void onLost(Network network) {
                            if (!network.equals(defaultNetwork)) return;
                            defaultNetwork = null;
                            reconnectNow("default-network-lost");
                            reconnectSecondaryStreams("default-network-lost");
                        }
                    };
                    cm.registerDefaultNetworkCallback(networkCallback);

                    // Tailscale keeps tun0 as the default network across Wi-Fi <-> 5G
                    // handoffs, so registerDefaultNetworkCallback stays silent while
                    // every TCP stream over the tunnel black-holes until the 60s timeout.
                    // Track the non-VPN underlay network so handoffs reconnect at once.
                    NetworkRequest underlayReq = new NetworkRequest.Builder()
                            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                            .build();
                    underlayCallback = new ConnectivityManager.NetworkCallback() {
                        @Override public void onAvailable(Network network) {
                            Network prev = underlayNetwork;
                            underlayNetwork = network;
                            if (prev == null || prev.equals(network)) return;
                            // Only nudge on underlay handoffs while a VPN is default;
                            // non-VPN switches already trigger defaultNetworkCallback.
                            Network active = defaultNetwork;
                            NetworkCapabilities caps = active != null ? cm.getNetworkCapabilities(active) : null;
                            if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                                NativeOutbox.wake();
                                reconnectNow("underlay-network-changed");
                                reconnectSecondaryStreams("underlay-network-changed");
                            }
                        }
                        @Override public void onLinkPropertiesChanged(Network network, LinkProperties lp) {
                            if (!network.equals(underlayNetwork) || lp == null) return;
                            String fp = lp.getInterfaceName() + "|" + lp.getLinkAddresses().size();
                            String prev = underlayFingerprint;
                            underlayFingerprint = fp;
                            if (prev == null || prev.equals(fp)) return;
                            Network active = defaultNetwork;
                            NetworkCapabilities caps = active != null ? cm.getNetworkCapabilities(active) : null;
                            if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                                NativeOutbox.wake();
                                reconnectNow("underlay-link-changed");
                                reconnectSecondaryStreams("underlay-link-changed");
                            }
                        }
                    };
                    cm.registerNetworkCallback(underlayReq, underlayCallback);
                }
            } catch (Throwable e) { Log.d(TAG, "network callback registration failed", e); }
        }

        // ACTION_SCREEN_ON — device waking from Doze; reconnect promptly.
        try {
            screenReceiver = new BroadcastReceiver() {
                @Override public void onReceive(Context c, Intent intent) {
                    if (Intent.ACTION_SCREEN_ON.equals(intent.getAction())) {
                        if (!isStreamFresh()) reconnectNow("screen-on");
                        reconnectSecondaryStreams("screen-on");
                    }
                }
            };
            IntentFilter f = new IntentFilter();
            f.addAction(Intent.ACTION_SCREEN_ON);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenReceiver, f, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(screenReceiver, f);
            }
        } catch (Throwable e) { Log.d(TAG, "screen receiver failed", e); }
    }

    /**
     * Whether the open stream has delivered something within one server ping
     * interval (25 s) plus slack. Doze suspends the network, so after a real
     * Doze stretch this is false and screen-on reconnects; a screen toggle on a
     * live stream leaves it alone.
     */
    private boolean isStreamFresh() {
        return sConnected && currentConn != null
                && SystemClock.elapsedRealtime() - lastEventMillis < SCREEN_ON_FRESH_MS;
    }

    private void unregisterNetworkAndScreenListeners() {
        if (networkCallback != null) {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(networkCallback);
            } catch (Throwable ignore) {}
            networkCallback = null;
        }
        if (underlayCallback != null) {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(underlayCallback);
            } catch (Throwable ignore) {}
            underlayCallback = null;
        }
        underlayNetwork = null;
        underlayFingerprint = null;
        if (screenReceiver != null) {
            try { unregisterReceiver(screenReceiver); } catch (Throwable ignore) {}
            screenReceiver = null;
        }
    }

    // ---- multi-computer background streams ----

    /**
     * Keep a lightweight SSE stream open for every other paired computer in
     * {@link NativeConfig#computers(Context)} so notifications arrive from all
     * machines without having to switch into each one first.
     */
    private void syncSecondaryStreams() {
        NotifyScope primary = currentScope();
        String primaryOrigin = primary != null ? primary.origin() : null;
        List<String> urls = NativeConfig.computers(this);
        Set<String> desired = new HashSet<>();

        for (String url : urls) {
            if (desired.size() >= MAX_SECONDARY_STREAMS) break;
            String origin = NativeConfig.originOf(url);
            if (origin == null || origin.equals(primaryOrigin)) continue;
            String token = TokenStore.getTokenForOrigin(this, origin);
            if (token == null || token.isEmpty()) continue;
            NotifyScope scope = NotifyScope.of(url, token);
            if (scope == null) continue;
            desired.add(origin);
            SecondaryStream existing = secondaryStreams.get(origin);
            if (existing != null && existing.scope.equals(scope) && existing.isAlive()) continue;
            if (existing != null) existing.stop();
            SecondaryStream stream = new SecondaryStream(scope);
            secondaryStreams.put(origin, stream);
            stream.start();
        }

        for (Map.Entry<String, SecondaryStream> entry : secondaryStreams.entrySet()) {
            if (!desired.contains(entry.getKey())) {
                SecondaryStream removed = secondaryStreams.remove(entry.getKey());
                if (removed != null) removed.stop();
            }
        }
    }

    private void stopSecondaryStreams() {
        for (SecondaryStream stream : secondaryStreams.values()) {
            stream.stop();
        }
        secondaryStreams.clear();
    }

    private void reconnectSecondaryStreams(String reason) {
        for (SecondaryStream stream : secondaryStreams.values()) {
            stream.reconnect(reason);
        }
    }

    private static String shortHostLabel(String origin) {
        try {
            String host = URI.create(origin).getHost();
            if (host == null || host.isEmpty()) return origin;
            int dot = host.indexOf('.');
            return dot > 0 ? host.substring(0, dot) : host;
        } catch (Throwable ignored) {
            return origin;
        }
    }

    private final class SecondaryStream {
        final NotifyScope scope;
        final String hostLabel;
        private final AtomicBoolean running = new AtomicBoolean(true);
        private volatile Thread thread;
        private volatile HttpURLConnection conn;
        private volatile long lastEventAt = 0L;

        SecondaryStream(NotifyScope scope) {
            this.scope = scope;
            this.hostLabel = shortHostLabel(scope.origin());
        }

        void start() {
            Thread t = new Thread(this::loop, "omp-sse-" + hostLabel);
            t.setDaemon(true);
            thread = t;
            t.start();
        }

        boolean isAlive() {
            Thread t = thread;
            return running.get() && t != null && t.isAlive();
        }

        void reconnect(String reason) {
            if ("screen-on".equals(reason)
                    && conn != null
                    && SystemClock.elapsedRealtime() - lastEventAt < SCREEN_ON_FRESH_MS) {
                return;
            }
            closeConn();
            Thread t = thread;
            if (t != null) t.interrupt();
        }

        void stop() {
            running.set(false);
            closeConn();
            Thread t = thread;
            if (t != null) t.interrupt();
        }

        private void closeConn() {
            HttpURLConnection c = conn;
            if (c != null) {
                try { c.disconnect(); } catch (Throwable ignore) {}
                conn = null;
            }
        }

        private void loop() {
            NotifyReconnectBackoff backoff = new NotifyReconnectBackoff();
            NotifyStreamSession.Host host = new NotifyStreamSession.Host() {
                @Override public boolean current(NotifyScope s) {
                    return shouldRun.get() && running.get() && !s.equals(currentScope());
                }
                @Override public void post(NotifyScope s, JSONObject payload) {
                    try {
                        JSONObject copy = new JSONObject(payload.toString());
                        String title = copy.optString("title", "omp-pulse");
                        String prefix = "[" + hostLabel + "] ";
                        if (!title.startsWith(prefix)) copy.put("title", prefix + title);
                        // Namespace tag by origin so identical session paths on two machines never collide.
                        String tag = copy.optString("tag", "");
                        if (!tag.isEmpty()) copy.put("tag", hostLabel + ":" + tag);
                        NotificationHelper.postFromPayload(NotifyService.this, copy, s);
                    } catch (Throwable e) {
                        Log.w(TAG, "secondary notify post failed", e);
                    }
                }
                @Override public void cancel(NotifyScope s, String daemonId, Set<String> ids) {
                    NotificationHelper.cancelInboxNotifications(NotifyService.this, s.key(), daemonId, ids);
                }
                @Override public void progress(NotifyScope s, JSONObject payload) {
                    // Omit ongoing progress bars for inactive machines to avoid shade clutter.
                }
                @Override public void show(NotifyScope s, JSONObject payload) {
                    // The tap path switches to that computer first.
                    onShowEvent(s, payload);
                }
                @Override public void rejected(String event, Throwable error) {
                    Log.w(TAG, "secondary notify event failed (" + hostLabel + "): " + event, error);
                }
            };

            while (shouldRun.get() && running.get()) {
                Thread.interrupted();
                if (scope.equals(currentScope())) break;
                HttpURLConnection c = null;
                try {
                    NotifyStreamSession session = new NotifyStreamSession(scope, NotifyInbox.store(NotifyService.this), host);
                    URL url = new URL(scope.apiBase() + STREAM_PATH);
                    c = (HttpURLConnection) url.openConnection();
                    conn = c;
                    c.setRequestMethod("GET");
                    c.setRequestProperty("Accept", "text/event-stream");
                    c.setRequestProperty("Cache-Control", "no-cache");
                    c.setInstanceFollowRedirects(false);
                    c.setRequestProperty("Authorization", "Bearer " + scope.token());
                    String cursor = session.cursor();
                    if (cursor != null && !cursor.isEmpty()) c.setRequestProperty("Last-Event-ID", cursor);
                    c.setConnectTimeout(15_000);
                    c.setReadTimeout(PING_TIMEOUT_MS);
                    c.setUseCaches(false);
                    c.setRequestProperty("X-Requested-With", "omp-pulse-android");
                    int code = c.getResponseCode();
                    if (code == 401 || code == 403) {
                        // Pairing on this secondary computer was revoked; stop retrying until re-paired.
                        Log.w(TAG, "secondary stream auth rejected (" + hostLabel + ") http=" + code);
                        break;
                    }
                    if (code != 200) {
                        try { InputStream es = c.getErrorStream(); if (es != null) es.close(); } catch (Throwable ignore) {}
                        sleepQuiet(backoff.delayMs());
                        backoff.recordFailure();
                        continue;
                    }
                    lastEventAt = SystemClock.elapsedRealtime();
                    backoff.streamOpened(lastEventAt);
                    NotifyInbox.flushAsync(NotifyService.this, scope);
                    try (InputStream is = c.getInputStream();
                         BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                        parseSecondarySse(br, backoff, session);
                    }
                    if (!shouldRun.get() || !running.get()) break;
                    sleepQuiet(backoff.delayMs());
                    backoff.recordFailure();
                } catch (InterruptedException ie) {
                    if (!shouldRun.get() || !running.get()) break;
                    Thread.interrupted();
                } catch (Throwable e) {
                    if (!shouldRun.get() || !running.get()) break;
                    if (Thread.interrupted()) continue;
                    sleepQuiet(backoff.delayMs());
                    backoff.recordFailure();
                } finally {
                    if (c != null) {
                        try { c.disconnect(); } catch (Throwable ignore) {}
                        if (conn == c) conn = null;
                    }
                }
            }
        }

        private void parseSecondarySse(BufferedReader br, NotifyReconnectBackoff backoff, NotifyStreamSession session) throws Exception {
            String line;
            String curId = null;
            String curEvent = null;
            StringBuilder curData = new StringBuilder();
            while (shouldRun.get() && running.get() && (line = br.readLine()) != null) {
                if (line.isEmpty()) {
                    lastEventAt = SystemClock.elapsedRealtime();
                    if (curData.length() > 0) {
                        String data = curData.toString();
                        if (data.endsWith("\n")) data = data.substring(0, data.length() - 1);
                        if (session.accept(curId, curEvent, data)) {
                            backoff.observedLiveness(lastEventAt);
                        }
                        if (session.stale()) throw new InterruptedException("secondary scope changed");
                    }
                    curId = null; curEvent = null; curData.setLength(0);
                    continue;
                }
                if (line.startsWith(":")) {
                    lastEventAt = SystemClock.elapsedRealtime();
                    backoff.observedLiveness(lastEventAt);
                    continue;
                }
                int colon = line.indexOf(':');
                String field = colon == -1 ? line : line.substring(0, colon);
                String value = colon == -1 ? "" : line.substring(colon + 1);
                if (value.startsWith(" ")) value = value.substring(1);
                if ("id".equals(field)) curId = value;
                else if ("event".equals(field)) curEvent = value;
                else if ("data".equals(field)) curData.append(value).append("\n");
            }
        }

        private void sleepQuiet(long baseMs) {
            long ms = baseMs + jitter.nextInt(1_000);
            try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        }
    }

    /**
     * Whether the current run mode has a daemon to stream from. Stopped ("unset") has none; the
     * stream would otherwise be aimed at the bundled app's own origin. Saved credentials are kept.
     */
    private static boolean hasDaemon(Context ctx) {
        return NativeConfig.serverUrl(ctx) != null;
    }

    /**
     * Starts the listener, or has a running one connect anew, when background delivery is on and
     * the app has a paired daemon. It reads which computers and credentials there are by itself:
     * a start that carried a credential could arrive after another computer had come in front,
     * and file it under that one. Repeated starts are safe.
     */
    public static void startIfPaired(Context ctx) {
        try {
            if (ctx == null || !NotificationPreferences.isBackgroundEnabled(ctx) || !hasDaemon(ctx)) return;
            String token = TokenStore.getToken(ctx);
            if (token == null || token.isEmpty()) return;
            Intent i = new Intent(ctx, NotifyService.class).setAction(ACTION_LISTEN);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
            sLastError = null;
            sLastHttpStatus = 0;
        } catch (Throwable e) {
            sLastError = "Could not start notification service: " + e.getClass().getSimpleName();
            Log.w(TAG, "startIfPaired failed", e);
        }
    }

    public static void stop(Context ctx) {
        try { ctx.stopService(new Intent(ctx, NotifyService.class)); }
        catch (Throwable e) { Log.w(TAG, "stop failed", e); }
    }
}
