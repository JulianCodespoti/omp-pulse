package com.omppulse.app;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

import java.nio.charset.StandardCharsets;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Android wiring for the shared notification inbox: which computer the phone serves right now,
 * where per-computer inbox state is kept, and read/dismiss acknowledgements.
 *
 * The logic lives in the platform-free {@link NotifyStreamSession}, {@link NotifyInboxStore} and
 * {@link NotifyAcks}, which the host-JDK tests run unchanged.
 */
final class NotifyInbox {
    /** Intent extras a notification carries so its actions can find the computer that sent it. */
    static final String EXTRA_SCOPE = "inboxScope";
    static final String EXTRA_DAEMON = "inboxDaemonId";
    static final String EXTRA_ID = "inboxNotificationId";

    private static final String TAG = "OmpNotifyInbox";
    private static final String PREFS = "omp_pulse_notify_inbox";

    private static NotifyInboxStore store;
    private static NotifyAcks acks;
    // One thread, started on demand and gone when idle: acknowledgements are rare.
    private static final ThreadPoolExecutor WORKER = new ThreadPoolExecutor(
            0, 1, 30, TimeUnit.SECONDS, new LinkedBlockingQueue<Runnable>(), runnable -> {
                Thread thread = new Thread(runnable, "omp-notify-ack");
                thread.setDaemon(true);
                return thread;
            });

    private NotifyInbox() {}

    static synchronized NotifyInboxStore store(Context context) {
        if (store == null) store = new NotifyInboxStore(new PrefsBacking(context.getApplicationContext()));
        return store;
    }

    private static synchronized NotifyAcks acks(Context context) {
        if (acks == null) {
            acks = new NotifyAcks(store(context), new NotifyAckClient(), System::currentTimeMillis);
        }
        return acks;
    }

    /**
     * The computer and pairing the phone serves now, or null when there is none (stopped, or not
     * paired). The address and the credential are read as a pair: a switch between the two reads
     * would otherwise present one computer's credential to another.
     */
    static NotifyScope currentScope(Context context) {
        for (int attempt = 0; attempt < 3; attempt++) {
            String url = NativeConfig.serverUrl(context);
            if (url == null) return null;
            String token = TokenStore.getToken(context);
            if (url.equals(NativeConfig.serverUrl(context)) && sameToken(token, TokenStore.getToken(context))) {
                return NotifyScope.of(url, token);
            }
        }
        return null;
    }

    private static boolean sameToken(String a, String b) {
        return a == null ? b == null : a.equals(b);
    }

    /** Queue an acknowledgement durably, now. Blocks on a small preferences write. */
    static void record(Context context, String scopeKey, String daemonId, String id, String state) {
        acks(context).record(scopeKey, daemonId, id, state);
    }

    /**
     * Resolve a stored scope key to either the active computer or one of the saved computers
     * whose stored token matches the scope's pairing fingerprint.
     */
    static NotifyScope resolveScopeForKey(Context context, String scopeKey) {
        NotifyScope current = currentScope(context);
        if (NotifyScope.permits(scopeKey, current)) return current;
        String origin = NotifyScope.originOfKey(scopeKey);
        if (origin == null) return null;
        String token = TokenStore.getTokenForOrigin(context, origin);
        if (token == null || token.isEmpty()) return null;
        NotifyScope candidate = NotifyScope.of(origin + "/app/", token);
        return NotifyScope.permits(scopeKey, candidate) ? candidate : null;
    }

    /** Send what is owed to the computer the phone serves now. Returns at once. */
    static void flushAsync(Context context) {
        Context app = context.getApplicationContext();
        WORKER.execute(() -> {
            NotifyScope scope = currentScope(app);
            if (scope != null) acks(app).flush(scope);
        });
    }

    /** Tell the computer that pointed at a conversation what became of it. It waits for seconds only: one try. */
    static void answerShow(NotifyScope scope, long id, String how) {
        byte[] body = ("{\"id\":" + id + ",\"how\":\"" + how + "\"}").getBytes(StandardCharsets.UTF_8);
        WORKER.execute(() -> {
            try {
                NotifyAckClient.post(scope, "/api/phone/shown", body);
            } catch (Exception unreachable) {
                Log.w(TAG, "show answer not sent", unreachable);
            }
        });
    }

    /** Send what is owed to a specific computer scope (used by multi-computer background streams). */
    static void flushAsync(Context context, NotifyScope scope) {
        if (scope == null) return;
        Context app = context.getApplicationContext();
        WORKER.execute(() -> acks(app).flush(scope));
    }

    /** Queue and send an acknowledgement without blocking the caller. */
    static void ack(Context context, String scopeKey, String daemonId, String id, String state) {
        Context app = context.getApplicationContext();
        WORKER.execute(() -> {
            record(app, scopeKey, daemonId, id, state);
            NotifyScope scope = resolveScopeForKey(app, scopeKey);
            if (scope != null) acks(app).flush(scope);
        });
    }

    /**
     * A tap on a notification. True when the tap may open the conversation on this computer: a
     * notification of this computer (marked read, as the user has now seen it), or one that predates
     * scopes. A notification from another computer must not steer this one's page to a path it
     * does not have, nor tell that computer anything the user did not see.
     */
    static boolean acceptTap(Context context, Intent intent) {
        String key = intent.getStringExtra(EXTRA_SCOPE);
        if (key == null || key.isEmpty()) return true;
        if (!NotifyScope.permits(key, currentScope(context))) return false;
        String daemon = intent.getStringExtra(EXTRA_DAEMON);
        String id = intent.getStringExtra(EXTRA_ID);
        if (daemon != null && id != null) ack(context, key, daemon, id, NotifyInboxStore.STATE_READ);
        return true;
    }

    static void forgetOrigin(Context context, String origin) {
        store(context).forgetOrigin(origin);
    }

    private static final class PrefsBacking implements NotifyInboxStore.Backing {
        private final SharedPreferences prefs;

        PrefsBacking(Context context) {
            prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        }

        @Override public String get(String key) { return prefs.getString(key, null); }

        // commit(): a queued acknowledgement is the user's decision and must outlive the process.
        @Override public void put(String key, String value) { prefs.edit().putString(key, value).commit(); }

        @Override public void remove(String key) { prefs.edit().remove(key).commit(); }
    }
}
