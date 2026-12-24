package com.omppulse.app;

import java.util.Collection;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

/**
 * When the native sender may ask the daemon again how a message stands.
 *
 * Every wake used to ask about every unfinished message of every chat, and the
 * job that guards a wake against process death asked it all again a moment
 * later. Opening a few chats while four messages were with their agents made 48
 * requests for one chat in one minute (2026-12-24), each keeping the radio up.
 *
 * So a message is asked about when somebody has heard something of it, when the
 * last answer got lost, or when its follow-up is due. A new message is never
 * held back. Past that, one chat gets {@link #BURST} answers at once and then one
 * every {@link #EVERY_MS}: at most 28 within any minute, whatever wakes the sender.
 */
final class ReceiptLookups {
    static final int BURST = 8;
    static final long EVERY_MS = 3_000;

    private static final class Lookup {
        final long askedAt;
        long dueAt;
        Lookup(long askedAt, long dueAt) { this.askedAt = askedAt; this.dueAt = dueAt; }
    }

    private final Map<String, Lookup> lookups = new HashMap<>();
    /** By chat: when the answers it has had are worked off, at one per EVERY_MS. */
    private final Map<String, Long> workedOffAt = new HashMap<>();

    /**
     * How long to wait before asking about this message: 0 means ask now, and that it is being
     * done. `unsent`: the daemon was never handed it, so asking is the first step of sending it.
     */
    synchronized long take(String commandId, String chat, boolean unsent, long now, long followUpMs) {
        Lookup last = lookups.get(commandId);
        if (!unsent && last != null && last.dueAt > now) return last.dueAt - now;
        if (!unsent || last != null) {
            Long worked = workedOffAt.get(chat);
            long wait = worked == null ? 0 : worked - now - (BURST - 1) * EVERY_MS;
            if (wait > 0) return wait;
        }
        lookups.put(commandId, new Lookup(now, now + followUpMs));
        return 0;
    }

    /** The daemon answered. A request that never reached it costs a chat nothing, so a dead link holds nothing back. */
    synchronized void answered(String chat, long now) {
        Long worked = workedOffAt.get(chat);
        workedOffAt.put(chat, Math.max(now, worked == null ? now : worked) + EVERY_MS);
    }

    /** There is news of these messages, or doubt about them; null: of any. Also during a lookup, which can be too old for it. */
    synchronized void heardOf(Collection<String> commandIds) {
        for (Map.Entry<String, Lookup> entry : lookups.entrySet()) {
            if (commandIds == null || commandIds.contains(entry.getKey())) entry.getValue().dueAt = 0;
        }
    }

    /** Zero for one never asked about, so that sorting by it lets each have its turn. */
    synchronized long askedAt(String commandId) {
        Lookup last = lookups.get(commandId);
        return last == null ? 0 : last.askedAt;
    }

    /** Forget whatever is not about one of the unfinished messages. */
    synchronized void keep(Collection<String> commandIds, long now) {
        lookups.keySet().retainAll(commandIds);
        Iterator<Long> chats = workedOffAt.values().iterator();
        while (chats.hasNext()) if (chats.next() <= now) chats.remove();
    }
}
