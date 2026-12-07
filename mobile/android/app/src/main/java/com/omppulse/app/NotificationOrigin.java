package com.omppulse.app;

import android.content.Intent;
import android.os.Bundle;

import org.json.JSONObject;

/**
 * Which computer a notification came from, and which of its inbox entries it is, carried on the
 * notification and every intent it owns (tap, reply, stop, swipe away).
 *
 * INVARIANT: set when the notification is posted, from the connection's captured
 * {@link NotifyScope}, never looked up when the user acts. A reply tapped after the phone moved to
 * another computer is refused rather than sent to the wrong one, and the swipe-away of a laptop's
 * notification is acknowledged to that laptop. {@code daemonId} and {@code notificationId} are null
 * for a computer that predates the shared inbox: those notifications keep the scope fence and
 * nothing else.
 */
final class NotificationOrigin {
    final String scopeKey;
    final String daemonId;
    final String notificationId;

    NotificationOrigin(String scopeKey, String daemonId, String notificationId) {
        this.scopeKey = scopeKey;
        this.daemonId = daemonId;
        this.notificationId = notificationId;
    }

    /** The origin of an inbox payload received on {@code scope}; null without a scope. */
    static NotificationOrigin of(NotifyScope scope, JSONObject payload) {
        if (scope == null) return null;
        Object daemon = payload.opt("daemonId");
        Object id = payload.opt("notificationId");
        boolean entry = daemon instanceof String && !((String) daemon).isEmpty()
                && id instanceof String && !((String) id).isEmpty();
        return new NotificationOrigin(scope.key(), entry ? (String) daemon : null, entry ? (String) id : null);
    }

    static NotificationOrigin from(Intent intent) {
        if (intent == null) return null;
        return build(intent.getStringExtra(NotifyInbox.EXTRA_SCOPE),
                intent.getStringExtra(NotifyInbox.EXTRA_DAEMON), intent.getStringExtra(NotifyInbox.EXTRA_ID));
    }

    static NotificationOrigin from(Bundle extras) {
        if (extras == null) return null;
        return build(extras.getString(NotifyInbox.EXTRA_SCOPE),
                extras.getString(NotifyInbox.EXTRA_DAEMON), extras.getString(NotifyInbox.EXTRA_ID));
    }

    private static NotificationOrigin build(String scopeKey, String daemonId, String notificationId) {
        if (scopeKey == null || scopeKey.isEmpty()) return null;
        boolean entry = daemonId != null && !daemonId.isEmpty() && notificationId != null && !notificationId.isEmpty();
        return new NotificationOrigin(scopeKey, entry ? daemonId : null, entry ? notificationId : null);
    }

    boolean hasEntry() { return notificationId != null; }

    void put(Intent intent) {
        intent.putExtra(NotifyInbox.EXTRA_SCOPE, scopeKey);
        if (hasEntry()) {
            intent.putExtra(NotifyInbox.EXTRA_DAEMON, daemonId);
            intent.putExtra(NotifyInbox.EXTRA_ID, notificationId);
        }
    }

    void put(Bundle extras) {
        extras.putString(NotifyInbox.EXTRA_SCOPE, scopeKey);
        if (hasEntry()) {
            extras.putString(NotifyInbox.EXTRA_DAEMON, daemonId);
            extras.putString(NotifyInbox.EXTRA_ID, notificationId);
        }
    }
}
