package com.omppulse.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;

/**
 * What the native client keeps about each computer's shared notification inbox, per
 * {@link NotifyScope}: the stream cursor, the notification IDs it has already handled, and the
 * read/dismiss acknowledgements still owed to the computer.
 *
 * INVARIANT: bounded and keyed by scope. At most {@link #MAX_SCOPES} computers keep a record
 * (least recently written is forgotten first), a record keeps at most {@link #MAX_SEEN} IDs, and at
 * most {@link #MAX_ACKS} acknowledgements wait, none older than {@link #ACK_TTL_MS}. Because the key is
 * origin plus pairing, switching computers neither loses nor shares a cursor: laptop A, then the
 * Pi, then A again resumes A where it stopped.
 *
 * Storage is a plain string map ({@link Backing}); the Android build backs it with preferences.
 * All methods are synchronized: the stream thread, notification receivers and the activity share one
 * instance.
 */
final class NotifyInboxStore {
    interface Backing {
        String get(String key);
        void put(String key, String value);
        void remove(String key);
    }

    static final int MAX_SCOPES = 8;
    static final int MAX_SEEN = 128;
    static final int MAX_ACKS = 256;
    static final long ACK_TTL_MS = 7L * 24 * 60 * 60 * 1000;
    static final String STATE_READ = "read";
    static final String STATE_DISMISSED = "dismissed";

    private static final String INDEX = "scopes";
    private static final String ACKS = "acks";
    private static final String RECORD = "record:";

    /** One computer's stream position and the IDs it must not announce again. */
    static final class Record {
        String cursor;
        String daemonId;
        final LinkedHashSet<String> seen = new LinkedHashSet<>();

        /** Remember {@code id}, forgetting the oldest beyond the bound. */
        void remember(String id) {
            seen.remove(id);
            seen.add(id);
            while (seen.size() > MAX_SEEN) {
                Iterator<String> oldest = seen.iterator();
                oldest.next();
                oldest.remove();
            }
        }
    }

    /** A read or dismiss the user made that the computer has not confirmed. */
    static final class Ack {
        final String scopeKey;
        final String daemonId;
        final String id;
        final String state;
        final long at;

        Ack(String scopeKey, String daemonId, String id, String state, long at) {
            this.scopeKey = scopeKey;
            this.daemonId = daemonId;
            this.id = id;
            this.state = state;
            this.at = at;
        }

        boolean sameAs(Ack other) {
            return scopeKey.equals(other.scopeKey) && daemonId.equals(other.daemonId)
                    && id.equals(other.id) && state.equals(other.state);
        }
    }

    private final Backing backing;

    NotifyInboxStore(Backing backing) {
        this.backing = backing;
    }

    synchronized Record load(NotifyScope scope) {
        Record record = new Record();
        String raw = backing.get(RECORD + scope.key());
        if (raw == null) return record;
        try {
            JSONObject json = new JSONObject(raw);
            record.cursor = text(json.opt("cursor"));
            record.daemonId = text(json.opt("daemonId"));
            JSONArray seen = json.optJSONArray("seen");
            for (int i = 0; seen != null && i < seen.length(); i++) {
                Object id = seen.opt(i);
                if (id instanceof String && !((String) id).isEmpty()) record.remember((String) id);
            }
        } catch (JSONException corrupt) {
            // A damaged record is a computer never seen: the next connection snapshots.
            return new Record();
        }
        return record;
    }

    synchronized void save(NotifyScope scope, Record record) {
        try {
            JSONObject json = new JSONObject();
            if (record.cursor != null) json.put("cursor", record.cursor);
            if (record.daemonId != null) json.put("daemonId", record.daemonId);
            JSONArray seen = new JSONArray();
            for (String id : record.seen) seen.put(id);
            json.put("seen", seen);
            backing.put(RECORD + scope.key(), json.toString());
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
        List<String> index = index();
        index.remove(scope.key());
        index.add(0, scope.key());
        while (index.size() > MAX_SCOPES) backing.remove(RECORD + index.remove(index.size() - 1));
        writeIndex(index);
    }

    /** Forget every record of a computer that was removed from this phone (any pairing). */
    synchronized void forgetOrigin(String origin) {
        if (origin == null) return;
        List<String> index = index();
        for (Iterator<String> it = index.iterator(); it.hasNext();) {
            String key = it.next();
            if (origin.equals(NotifyScope.originOfKey(key))) {
                backing.remove(RECORD + key);
                it.remove();
            }
        }
        writeIndex(index);
        List<Ack> kept = new ArrayList<>();
        for (Ack ack : readAcks()) if (!origin.equals(NotifyScope.originOfKey(ack.scopeKey))) kept.add(ack);
        writeAcks(kept);
    }

    /**
     * Queue an acknowledgement. One pending entry per notification: a dismissal replaces a read
     * (it says more), a read never replaces a dismissal, and a repeat changes nothing.
     */
    synchronized void addAck(Ack added) {
        List<Ack> acks = readAcks();
        for (int i = 0; i < acks.size(); i++) {
            Ack existing = acks.get(i);
            if (!existing.scopeKey.equals(added.scopeKey) || !existing.daemonId.equals(added.daemonId)
                    || !existing.id.equals(added.id)) continue;
            if (STATE_READ.equals(existing.state) && STATE_DISMISSED.equals(added.state)) {
                acks.set(i, added);
                writeAcks(acks);
            }
            return;
        }
        acks.add(added);
        while (acks.size() > MAX_ACKS) acks.remove(0);
        writeAcks(acks);
    }

    /** The acknowledgements owed to one scope, oldest first; expired ones are dropped for good. */
    synchronized List<Ack> acks(String scopeKey, long now) {
        List<Ack> all = readAcks();
        List<Ack> live = new ArrayList<>();
        List<Ack> mine = new ArrayList<>();
        for (Ack ack : all) {
            if (now - ack.at > ACK_TTL_MS) continue;
            live.add(ack);
            if (ack.scopeKey.equals(scopeKey)) mine.add(ack);
        }
        if (live.size() != all.size()) writeAcks(live);
        return mine;
    }

    /** Remove exactly these entries. An entry replaced meanwhile (a dismissal over a read) stays. */
    synchronized void removeAcks(List<Ack> done) {
        List<Ack> kept = new ArrayList<>();
        for (Ack ack : readAcks()) {
            boolean finished = false;
            for (Ack d : done) {
                if (ack.sameAs(d)) { finished = true; break; }
            }
            if (!finished) kept.add(ack);
        }
        writeAcks(kept);
    }

    private static String text(Object value) {
        return value instanceof String && !((String) value).isEmpty() ? (String) value : null;
    }

    private List<String> index() {
        List<String> keys = new ArrayList<>();
        String raw = backing.get(INDEX);
        if (raw == null) return keys;
        try {
            JSONArray array = new JSONArray(raw);
            for (int i = 0; i < array.length(); i++) {
                String key = array.optString(i, "");
                if (!key.isEmpty() && !keys.contains(key)) keys.add(key);
            }
        } catch (JSONException corrupt) {
            // Records outside a damaged index age out only when their scope is written again.
        }
        return keys;
    }

    private void writeIndex(List<String> keys) {
        JSONArray array = new JSONArray();
        for (String key : keys) array.put(key);
        backing.put(INDEX, array.toString());
    }

    private List<Ack> readAcks() {
        List<Ack> acks = new ArrayList<>();
        String raw = backing.get(ACKS);
        if (raw == null) return acks;
        try {
            JSONArray array = new JSONArray(raw);
            for (int i = 0; i < array.length(); i++) {
                JSONObject entry = array.optJSONObject(i);
                if (entry == null) continue;
                String scopeKey = text(entry.opt("s"));
                String daemonId = text(entry.opt("d"));
                String id = text(entry.opt("i"));
                String state = text(entry.opt("t"));
                if (scopeKey == null || daemonId == null || id == null
                        || !(STATE_READ.equals(state) || STATE_DISMISSED.equals(state))) continue;
                acks.add(new Ack(scopeKey, daemonId, id, state, entry.optLong("at")));
            }
        } catch (JSONException corrupt) {
            // Nothing in a damaged queue can be trusted to address the right computer.
            return new ArrayList<>();
        }
        return acks;
    }

    private void writeAcks(List<Ack> acks) {
        try {
            JSONArray array = new JSONArray();
            for (Ack ack : acks) {
                array.put(new JSONObject().put("s", ack.scopeKey).put("d", ack.daemonId)
                        .put("i", ack.id).put("t", ack.state).put("at", ack.at));
            }
            backing.put(ACKS, array.toString());
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }
}
