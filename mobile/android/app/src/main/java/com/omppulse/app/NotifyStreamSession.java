package com.omppulse.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.Set;

/**
 * One notification stream connection's view of the computer it was opened for.
 *
 * The stream is requested with {@code ?inbox=1}. A computer that knows the shared inbox answers
 * with versioned events, a computer that does not answers as it always did, and both are handled
 * here:
 *
 * <ul>
 *   <li>{@code snapshot} (first connect or a cursor the computer no longer holds): the inbox as it
 *       is now. It never posts anything; it only clears notifications the inbox already has read
 *       or dismissed and moves the cursor.
 *   <li>{@code notify} with a {@code notificationId}: posts, once. An ID already delivered, or
 *       already read or dismissed anywhere (earlier in this same backlog included), is not posted
 *       again.
 *   <li>{@code state} (another device read or dismissed): clears the matching notification by its
 *       exact ID. It never posts.
 *   <li>{@code notify} without a {@code notificationId}: an older computer. Posted exactly as before,
 *       with its numeric cursor.
 *   <li>{@code progress}: a live status tick, unchanged, but fenced like everything else.
 *   <li>{@code show}: another screen of the same person points at a conversation.
 * </ul>
 *
 * INVARIANT: the session holds the scope it was created with. Every effect (a post, a clear, a
 * cursor write) first asks {@link Host#current} whether that scope is still the one the phone
 * serves; when it is not, the session turns {@link #stale} and does nothing more, so a callback that
 * outlives a computer switch cannot touch the new computer's notifications or cursor.
 *
 * Delivered is not read is not answered: IDs here only stop a notification from sounding twice.
 * Whether a question is still open is the computer's business and is never inferred from them.
 */
final class NotifyStreamSession {
    interface Host {
        /** Whether the phone still serves {@code scope} (and this connection may still act). */
        boolean current(NotifyScope scope);
        /** Post a notification payload as a normal, alerting notification. */
        void post(NotifyScope scope, JSONObject payload);
        /** Remove only the displayed entries with these exact IDs. */
        void cancel(NotifyScope scope, String daemonId, Set<String> ids);
        void progress(NotifyScope scope, JSONObject payload);
        /** Bring this conversation to the screen now. */
        void show(NotifyScope scope, JSONObject payload);
        /** An event that could not be handled; never include its payload, it carries conversation text. */
        void rejected(String event, Throwable error);
    }

    private final NotifyScope scope;
    private final NotifyInboxStore store;
    private final Host host;
    private final NotifyInboxStore.Record record;
    private boolean stale;
    private boolean dirty;

    NotifyStreamSession(NotifyScope scope, NotifyInboxStore store, Host host) {
        this.scope = scope;
        this.store = store;
        this.host = host;
        this.record = store.load(scope);
    }

    NotifyScope scope() { return scope; }

    /** The {@code Last-Event-ID} to resume from, or null to start from a snapshot. */
    String cursor() { return record.cursor; }

    /** Adopt a cursor from before the inbox existed; ignored once a cursor is known. */
    void adoptLegacyCursor(String cursor) {
        if (cursor == null || cursor.isEmpty() || record.cursor != null) return;
        record.cursor = cursor;
        dirty = true;
        persist();
    }

    boolean stale() { return stale; }

    /**
     * Handle one completed envelope that carried data.
     *
     * @return whether it was a recognised, well-formed event (liveness for the reconnect policy)
     */
    boolean accept(String sseId, String event, String data) {
        if (!fence()) return false;
        boolean notification = event == null || "notify".equals(event);
        boolean valid = false;
        // Like the legacy cursor, an envelope's id is kept even when its event is unknown or
        // malformed: replaying it would fail the same way.
        boolean advance = sseId != null && !sseId.isEmpty();
        if (notification || "progress".equals(event) || "show".equals(event) || "snapshot".equals(event)
                || "state".equals(event) || "ping".equals(event)) {
            try {
                JSONObject payload = new JSONObject(data);
                valid = true;
                if (notification) advance &= onNotify(payload);
                else if ("progress".equals(event)) host.progress(scope, payload);
                else if ("show".equals(event)) host.show(scope, payload);
                else if ("snapshot".equals(event)) {
                    onSnapshot(sseId, payload);
                    advance = false;
                }
                else if ("state".equals(event)) advance &= onState(payload);
            } catch (JSONException malformed) {
                host.rejected(event, malformed);
            } catch (RuntimeException failed) {
                host.rejected(event, failed);
            }
        }
        if (advance && !stale) {
            record.cursor = sseId;
            dirty = true;
        }
        persist();
        return valid;
    }

    private boolean onNotify(JSONObject payload) {
        String id = text(payload, "notificationId");
        String daemon = text(payload, "daemonId");
        if (id.isEmpty() || daemon.isEmpty()) {
            host.post(scope, payload);
            return true;
        }
        if (!sameDaemon(daemon)) return false;
        if (handled(payload)) {
            clear(daemon, id);
        } else if (!record.seen.contains(id)) {
            host.post(scope, payload);
            record.remember(id);
            dirty = true;
        }
        return true;
    }

    private boolean onState(JSONObject payload) {
        String id = text(payload, "notificationId");
        String daemon = text(payload, "daemonId");
        if (id.isEmpty() || daemon.isEmpty()) return true;
        if (!sameDaemon(daemon)) return false;
        if (handled(payload)) clear(daemon, id);
        return true;
    }

    /** Reconciles the inbox and sets the cursor itself: a snapshot's cursor is in its data. */
    private void onSnapshot(String sseId, JSONObject payload) {
        String daemon = text(payload, "daemonId");
        if (!daemon.isEmpty()) {
            // A different computer answering at the same address owns none of what was remembered.
            if (record.daemonId != null && !record.daemonId.equals(daemon)) record.seen.clear();
            record.daemonId = daemon;
        }
        JSONArray inbox = payload.optJSONArray("notifications");
        Set<String> cleared = new LinkedHashSet<>();
        for (int i = 0; inbox != null && i < inbox.length(); i++) {
            JSONObject item = inbox.optJSONObject(i);
            if (item == null) continue;
            String id = text(item, "notificationId");
            String owner = text(item, "daemonId");
            if (owner.isEmpty()) owner = record.daemonId == null ? "" : record.daemonId;
            if (id.isEmpty() || owner.isEmpty() || !owner.equals(record.daemonId)) continue;
            // Unread items are left alone: a snapshot reconciles, it does not announce.
            if (handled(item)) {
                record.remember(id);
                cleared.add(id);
            }
        }
        if (!cleared.isEmpty()) host.cancel(scope, record.daemonId, cleared);
        String cursor = text(payload, "cursor");
        if (cursor.isEmpty() && sseId != null) cursor = sseId;
        if (!cursor.isEmpty()) record.cursor = cursor;
        dirty = true;
    }

    private void clear(String daemon, String id) {
        record.remember(id);
        dirty = true;
        host.cancel(scope, daemon, Collections.singleton(id));
    }

    private boolean sameDaemon(String daemon) {
        if (record.daemonId == null) {
            record.daemonId = daemon;
            dirty = true;
            return true;
        }
        return record.daemonId.equals(daemon);
    }

    private static boolean handled(JSONObject notification) {
        return notification.optBoolean("read", false) || notification.optBoolean("dismissed", false);
    }

    // A JSON null reads as the text "null" through optString; only a real string counts.
    private static String text(JSONObject object, String key) {
        Object value = object.opt(key);
        return value instanceof String ? (String) value : "";
    }

    private boolean fence() {
        if (!stale && !host.current(scope)) stale = true;
        return !stale;
    }

    private void persist() {
        if (!dirty || !fence()) return;
        store.save(scope, record);
        dirty = false;
    }
}
