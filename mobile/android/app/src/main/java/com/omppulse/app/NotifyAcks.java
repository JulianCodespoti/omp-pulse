package com.omppulse.app;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

/**
 * Tells a computer which of its notifications the user read or dismissed on this phone.
 *
 * An acknowledgement is queued durably in {@link NotifyInboxStore} first and sent afterwards, so
 * a tap with no connection is not lost: it waits, and the next flush for that computer sends it.
 *
 * INVARIANT: an entry is only ever sent to the computer it names, with that computer's
 * credential. {@link #flush} takes the scope to send for and touches only that scope's entries, so
 * a read made on laptop A waits while the phone is on the Pi and goes out when A is current again.
 * The server treats an acknowledgement as idempotent, so a flush that died after the server
 * answered simply sends it again. Entries the server refuses for good (the pairing may not
 * acknowledge, is revoked, or the computer does not know the call) are dropped rather than retried
 * forever; only a missing connection, a timeout, 429 or a server error keeps them.
 */
final class NotifyAcks {
    interface Transport {
        /** POST one batch; returns the HTTP status. */
        int post(NotifyScope scope, String daemonId, String state, List<String> ids) throws IOException;
    }

    interface Clock {
        long now();
    }

    /** Ids per request: the server bounds a request, so a long queue goes out in several. */
    static final int MAX_IDS = 50;

    private final NotifyInboxStore store;
    private final Transport transport;
    private final Clock clock;
    private final Object flushing = new Object();

    NotifyAcks(NotifyInboxStore store, Transport transport, Clock clock) {
        this.store = store;
        this.transport = transport;
        this.clock = clock;
    }

    void record(String scopeKey, String daemonId, String id, String state) {
        if (scopeKey == null || daemonId == null || id == null || scopeKey.isEmpty()
                || daemonId.isEmpty() || id.isEmpty()) return;
        store.addAck(new NotifyInboxStore.Ack(scopeKey, daemonId, id, state, clock.now()));
    }

    /**
     * Send everything owed to {@code scope}. Single-flight; blocks for the network.
     *
     * @return true when nothing is owed to the scope any more
     */
    boolean flush(NotifyScope scope) {
        synchronized (flushing) {
            while (true) {
                List<NotifyInboxStore.Ack> owed = store.acks(scope.key(), clock.now());
                if (owed.isEmpty()) return true;
                NotifyInboxStore.Ack first = owed.get(0);
                List<NotifyInboxStore.Ack> batch = new ArrayList<>();
                List<String> ids = new ArrayList<>();
                for (NotifyInboxStore.Ack ack : owed) {
                    if (batch.size() == MAX_IDS) break;
                    if (ack.daemonId.equals(first.daemonId) && ack.state.equals(first.state)) {
                        batch.add(ack);
                        ids.add(ack.id);
                    }
                }
                int status;
                try {
                    status = transport.post(scope, first.daemonId, first.state, ids);
                } catch (IOException offline) {
                    return false;
                }
                boolean retry = status == 408 || status == 429 || status >= 500;
                if (retry) return false;
                // 2xx is done; any other status will not change by asking again.
                store.removeAcks(batch);
            }
        }
    }
}
