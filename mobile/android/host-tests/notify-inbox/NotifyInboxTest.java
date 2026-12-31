package com.omppulse.app;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The native client of the shared notification inbox: per-computer positions, exact-ID
 * display/clear/dedup, read and dismiss acknowledgements, and above all what happens when the phone
 * moves between computers while connections and callbacks from the previous one are still alive.
 */
public final class NotifyInboxTest {
    private static int checks;

    private static void check(boolean condition, String name) {
        if (!condition) throw new AssertionError(name);
        checks++;
        System.out.println("PASS " + name);
    }

    private static <T> void same(T expected, T actual, String name) {
        if (!expected.equals(actual)) throw new AssertionError(name + ": expected " + expected + " but was " + actual);
        checks++;
        System.out.println("PASS " + name);
    }

    // ---- fixtures ----

    static final class MemoryBacking implements NotifyInboxStore.Backing {
        final Map<String, String> values = new HashMap<>();
        @Override public String get(String key) { return values.get(key); }
        @Override public void put(String key, String value) { values.put(key, value); }
        @Override public void remove(String key) { values.remove(key); }
    }

    /** What the phone would do, as a log; {@link #serving} is the computer the phone serves right now. */
    static final class FakeHost implements NotifyStreamSession.Host {
        NotifyScope serving;
        final List<String> log = new ArrayList<>();
        int rejected;
        int shadeScans;

        @Override public boolean current(NotifyScope scope) { return scope.equals(serving); }
        Runnable duringPost;
        @Override public void post(NotifyScope scope, JSONObject payload) {
            if (duringPost != null) duringPost.run();
            log.add("post " + name(scope) + " " + (payload.opt("notificationId") instanceof String ? payload.optString("notificationId") : "legacy:" + payload.optString("tag", "")));
        }
        @Override public void cancel(NotifyScope scope, String daemonId, Set<String> ids) {
            shadeScans++;
            for (String id : ids) log.add("cancel " + name(scope) + " " + id);
        }
        @Override public void progress(NotifyScope scope, JSONObject payload) {
            log.add("progress " + name(scope) + " " + payload.optString("kind", ""));
        }
        @Override public void show(NotifyScope scope, JSONObject payload) {
            log.add("show " + name(scope) + " " + payload.optString("sessionPath", ""));
        }
        @Override public void rejected(String event, Throwable error) { rejected++; }
        List<String> take() { List<String> out = new ArrayList<>(log); log.clear(); return out; }
    }

    static String name(NotifyScope scope) {
        if (scope.equals(A)) return "A";
        if (scope.equals(A2)) return "A2";
        if (scope.equals(PI)) return "Pi";
        if (scope.equals(B)) return "B";
        return scope.key();
    }

    static final NotifyScope A = NotifyScope.of("https://laptop-a.tail.ts.net/app/", "token-a");
    static final NotifyScope A2 = NotifyScope.of("https://laptop-a.tail.ts.net/app/", "token-a-repaired");
    static final NotifyScope PI = NotifyScope.of("https://pi.tail.ts.net:8443/app/", "token-pi");
    static final NotifyScope B = NotifyScope.of("https://laptop-b.tail.ts.net/app/", "token-b");

    static String notification(String daemon, String id, boolean read, boolean dismissed) {
        return "{\"title\":\"T\",\"body\":\"B\",\"kind\":\"agent_end\",\"sessionPath\":\"/s/1.jsonl\","
                + "\"tag\":\"omp-agent_end-1\",\"daemonId\":\"" + daemon + "\",\"notificationId\":\"" + id
                + "\",\"read\":" + read + ",\"dismissed\":" + dismissed + "}";
    }

    static String unread(String daemon, String id) { return notification(daemon, id, false, false); }

    static String snapshot(String daemon, String cursor, String... items) {
        return "{\"daemonId\":\"" + daemon + "\",\"cursor\":\"" + cursor + "\",\"notifications\":["
                + String.join(",", items) + "]}";
    }

    static NotifyStreamSession open(NotifyScope scope, NotifyInboxStore store, FakeHost host) {
        return new NotifyStreamSession(scope, store, host);
    }

    // ---- scope ----

    static void scopeIdentity() {
        same("https://laptop-a.tail.ts.net", A.origin(), "origin lowers case and drops the default port");
        same("https://pi.tail.ts.net:8443", PI.origin(), "origin keeps a non-default port");
        check(NotifyScope.of("https://LAPTOP-A.tail.ts.net:443/app/", "token-a").equals(A), "same computer and pairing is one scope");
        check(!A.equals(A2), "the same computer paired again is another scope");
        check(!A.key().contains("token-a"), "the key carries no credential");
        check(!A.toString().contains("token-a"), "the credential never reaches a log line");
        check(NotifyScope.of("ftp://x/app/", "t") == null && NotifyScope.of("https://x/app/", "") == null
                && NotifyScope.of(null, "t") == null && NotifyScope.of("not a url", "t") == null, "unusable inputs have no scope");
        same("https://laptop-a.tail.ts.net", NotifyScope.originOfKey(A.key()), "a key names its origin");
        check(NotifyScope.permits(A.key(), A) && !NotifyScope.permits(A.key(), PI) && !NotifyScope.permits(A.key(), A2)
                && !NotifyScope.permits(A.key(), null), "work for A may act only on A");
        check(NotifyScope.permits(null, A) && NotifyScope.permits("", A) && !NotifyScope.permits(null, null),
                "work from before scopes acts on the current computer, as it always did");
    }

    // ---- store ----

    static void storeIsBoundedAndKeyed() {
        MemoryBacking backing = new MemoryBacking();
        NotifyInboxStore store = new NotifyInboxStore(backing);
        NotifyInboxStore.Record record = store.load(A);
        check(record.cursor == null && record.daemonId == null && record.seen.isEmpty(), "an unknown computer starts empty");
        record.cursor = "c1";
        record.daemonId = "dA";
        record.remember("n1");
        store.save(A, record);
        NotifyInboxStore.Record other = store.load(A2);
        check(other.cursor == null, "another pairing of the same address shares nothing");
        same("c1", new NotifyInboxStore(backing).load(A).cursor, "a record survives a restart");
        check(new NotifyInboxStore(backing).load(A).seen.contains("n1"), "so do the IDs already handled");
        for (String value : backing.values.values()) check(!value.contains("token-a"), "nothing the store keeps holds a credential");

        NotifyInboxStore.Record many = store.load(PI);
        for (int i = 0; i < NotifyInboxStore.MAX_SEEN + 40; i++) many.remember("id" + i);
        store.save(PI, many);
        NotifyInboxStore.Record reloaded = store.load(PI);
        same(NotifyInboxStore.MAX_SEEN, reloaded.seen.size(), "handled IDs are bounded");
        check(!reloaded.seen.contains("id0") && reloaded.seen.contains("id" + (NotifyInboxStore.MAX_SEEN + 39)),
                "the oldest IDs are forgotten first");

        for (int i = 0; i < NotifyInboxStore.MAX_SCOPES + 3; i++) {
            NotifyScope scope = NotifyScope.of("https://host" + i + ".example/app/", "t" + i);
            NotifyInboxStore.Record r = store.load(scope);
            r.cursor = "c" + i;
            store.save(scope, r);
        }
        int records = 0;
        for (String key : backing.values.keySet()) if (key.startsWith("record:")) records++;
        same(NotifyInboxStore.MAX_SCOPES, records, "records of computers are bounded");
        check(store.load(NotifyScope.of("https://host0.example/app/", "t0")).cursor == null
                && "c10".equals(store.load(NotifyScope.of("https://host10.example/app/", "t10")).cursor),
                "the least recently written computer is forgotten");

        backing.values.put("record:" + A.key(), "{broken");
        check(store.load(A).cursor == null, "a damaged record reads as a computer never seen");
        backing.values.put("scopes", "][");
        check(store.load(B).cursor == null, "a damaged index does not stop a load");
    }

    static void forgettingAComputer() {
        MemoryBacking backing = new MemoryBacking();
        NotifyInboxStore store = new NotifyInboxStore(backing);
        for (NotifyScope scope : new NotifyScope[] {A, A2, PI}) {
            NotifyInboxStore.Record r = store.load(scope);
            r.cursor = "c-" + name(scope);
            store.save(scope, r);
            store.addAck(new NotifyInboxStore.Ack(scope.key(), "d", "n", "read", 1000));
        }
        store.forgetOrigin(A.origin());
        check(store.load(A).cursor == null && store.load(A2).cursor == null, "forgetting a computer drops every pairing of it");
        check("c-Pi".equals(store.load(PI).cursor), "and leaves the others");
        check(store.acks(A.key(), 1000).isEmpty() && store.acks(A2.key(), 1000).isEmpty()
                && store.acks(PI.key(), 1000).size() == 1, "its owed acknowledgements go with it");
    }

    // ---- session: v2 events ----

    static void snapshotReconcilesSilently() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeHost host = new FakeHost();
        host.serving = A;
        NotifyStreamSession session = open(A, store, host);
        check(session.cursor() == null, "a first connection has no position and asks for a snapshot");
        boolean valid = session.accept(null, "snapshot", snapshot("dA", "v1.dA.10",
                unread("dA", "n1"), notification("dA", "n2", true, false), notification("dA", "n3", false, true),
                notification("dA", "n2", true, true),
                notification("dOther", "n4", true, false)));
        check(valid, "a snapshot is a valid event");
        same(Arrays.asList("cancel A n2", "cancel A n3"), host.take(),
                "a snapshot posts nothing; it clears what the inbox already has read or dismissed, for its own computer only");
        same(1, host.shadeScans, "all handled entries are reconciled in one pass, even with duplicate IDs");
        same("v1.dA.10", store.load(A).cursor, "its cursor is the one in its data");
        check(store.load(A).seen.contains("n2") && store.load(A).seen.contains("n3") && !store.load(A).seen.contains("n1"),
                "read and dismissed are remembered, unread is not claimed as handled");
        session.accept("v1.dA.11", "notify", unread("dA", "n1"));
        same(Arrays.asList("post A n1"), host.take(), "an unread item the snapshot left alone still announces when it arrives live");
    }

    static void notifyIsPostedOnceAndExactIdsRule() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeHost host = new FakeHost();
        host.serving = A;
        NotifyStreamSession session = open(A, store, host);
        session.accept(null, "snapshot", snapshot("dA", "c0"));
        session.accept("c1", "notify", unread("dA", "n1"));
        session.accept("c1", "notify", unread("dA", "n1"));
        same(Arrays.asList("post A n1"), host.take(), "an ID already delivered does not sound twice");
        session.accept("c2", "notify", notification("dA", "n2", true, false));
        session.accept("c3", "notify", notification("dA", "n3", false, true));
        same(Arrays.asList("cancel A n2", "cancel A n3"), host.take(), "a replayed read or dismissed item is cleared, never posted");

        session.accept("c4", "state", notification("dA", "n1", true, false));
        same(Arrays.asList("cancel A n1"), host.take(), "another device reading clears that exact ID");
        session.accept("c5", "state", unread("dA", "n9"));
        check(host.take().isEmpty(), "a state without read or dismissed changes nothing");

        // A later ack inside the same backlog: the state comes first, the stale unread copy after it.
        session.accept("c6", "state", notification("dA", "n7", false, true));
        session.accept("c7", "notify", unread("dA", "n7"));
        same(Arrays.asList("cancel A n7"), host.take(), "a notify after its own dismissal in the same backlog does not sound");

        session.accept("c8", "state", notification("dA", "n8", true, false));
        host.take();
        session.accept("c9", "notify", unread("dA", "n8"));
        check(host.take().isEmpty(), "a read item replayed unread stays quiet");
        same("c9", store.load(A).cursor, "each handled event moves the cursor");

        FakeHost fresh = new FakeHost();
        fresh.serving = A;
        NotifyStreamSession restarted = open(A, store, fresh);
        same("c9", restarted.cursor(), "after a restart the stream resumes from the stored cursor");
        restarted.accept("c1", "notify", unread("dA", "n1"));
        check(fresh.take().isEmpty(), "and a replay after a restart does not announce what was already delivered");
        restarted.accept("c10", "notify", unread("dA", "n10"));
        same(List.of("post A n10"), fresh.take(), "a new turn's identical final text and tag still alert after replay");
    }

    static void foreignComputerAtTheSameAddress() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeHost host = new FakeHost();
        host.serving = A;
        NotifyStreamSession session = open(A, store, host);
        session.accept(null, "snapshot", snapshot("dA", "c0"));
        session.accept("c1", "notify", unread("dA", "n1"));
        host.take();
        check(session.accept("zz", "notify", unread("dX", "n2")), "an event for another daemon is still a well-formed event");
        check(host.take().isEmpty() && "c1".equals(store.load(A).cursor), "but it is not posted and does not move the cursor");
        session.accept(null, "snapshot", snapshot("dX", "x0", notification("dX", "n1", true, false)));
        same(Arrays.asList("cancel A n1"), host.take(), "a snapshot from a replacement daemon is taken as authoritative");
        same("dX", store.load(A).daemonId, "and becomes the computer's identity");
        session.accept("x1", "notify", unread("dX", "n1"));
        check(host.take().isEmpty(), "what the replacement already reported read is not announced");
        check(store.load(A).seen.size() == 1, "only the new daemon's own IDs are remembered, not the old one's");
    }

    static void olderComputerKeepsLegacyBehaviour() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeHost host = new FakeHost();
        host.serving = A;
        NotifyStreamSession session = open(A, store, host);
        check(session.cursor() == null, "no position yet");
        check(session.accept("41", "notify", "{\"title\":\"T\",\"tag\":\"omp-agent_end-1\",\"kind\":\"agent_end\"}"), "legacy notify is valid");
        check(session.accept("42", null, "{\"title\":\"T\",\"tag\":\"omp-agent_end-1\"}"), "a bare data frame is a notification too");
        same(Arrays.asList("post A legacy:omp-agent_end-1", "post A legacy:omp-agent_end-1"), host.take(),
                "without IDs every event posts, as before (the tag replaces the notification)");
        same("42", session.cursor(), "the numeric cursor is kept for the older computer to replay from");
        check(!session.accept("43", "unknown", "{}") && "43".equals(store.load(A).cursor), "an unknown event is invalid but moves the cursor, as before");
        check(!session.accept("44", "notify", "broken") && "44".equals(store.load(A).cursor), "a malformed one too");
        check(host.rejected == 1, "a malformed event is reported without its payload");
        check(!session.accept("45", "notify", "[]"), "an array is not a notification");
        check(session.accept(null, "ping", "{}") && host.take().isEmpty(), "a ping is transport only");
        check(session.accept(null, "progress", "{\"kind\":\"progress\"}"), "progress is valid");
        same(Arrays.asList("progress A progress"), host.take(), "and reaches the progress handler untouched");
        String before = store.load(A).cursor;
        check(session.accept(null, "show", "{\"sessionPath\":\"/s/a.jsonl\",\"title\":\"A\"}"), "show is valid");
        same(Arrays.asList("show A /s/a.jsonl"), host.take(), "and names the conversation to bring up");
        same(before, store.load(A).cursor, "and is no position to resume from: a wish is not repeated later");
        check(session.accept("46", "notify", "{\"notificationId\":null,\"daemonId\":null}"), "JSON nulls are well-formed");
        same(Arrays.asList("post A legacy:"), host.take(), "but they are not IDs: the event is handled as an older computer's");
    }

    static void oldPositionIsAdoptedOnce() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeHost host = new FakeHost();
        host.serving = A;
        NotifyStreamSession session = open(A, store, host);
        session.adoptLegacyCursor("77");
        same("77", session.cursor(), "a position saved by an earlier version becomes this computer's");
        session.adoptLegacyCursor("12");
        same("77", session.cursor(), "but never replaces one already known");
        same("77", open(A, store, host).cursor(), "and it is kept");
    }

    // ---- the phone moves between computers ----

    static void laptopThenPiThenLaptopAndAnother() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeHost host = new FakeHost();

        // 1. connected to laptop A
        host.serving = A;
        NotifyStreamSession a1 = open(A, store, host);
        a1.accept(null, "snapshot", snapshot("dA", "cA1"));
        a1.accept("cA2", "notify", unread("dA", "n1"));
        same(Arrays.asList("post A n1"), host.take(), "A: first notification");

        // 2. the user switches to the Pi; A's connection is still reading
        host.serving = PI;
        check(!a1.accept("cA3", "notify", unread("dA", "n2")), "A's late event is refused after the switch");
        check(a1.stale(), "and its connection learns it is stale");
        check(!a1.accept("cA4", "state", notification("dA", "n1", true, false)), "so is a late state");
        check(!a1.accept(null, "progress", "{\"kind\":\"progress\"}"), "and a late progress tick");
        check(!a1.accept(null, "show", "{\"sessionPath\":\"/s/a.jsonl\"}"), "and a late wish to show a chat");
        check(!a1.accept("cA5", "snapshot", snapshot("dA", "cA5")), "and a late snapshot");
        check(host.take().isEmpty(), "nothing of A's reaches the Pi's shade");
        same("cA2", store.load(A).cursor, "and A's position is not moved by a callback from the past");

        NotifyStreamSession pi1 = open(PI, store, host);
        check(pi1.cursor() == null, "the Pi starts from its own position, not A's");
        pi1.accept(null, "snapshot", snapshot("dPi", "cPi1"));
        pi1.accept("cPi2", "notify", unread("dPi", "n1"));
        same(Arrays.asList("post Pi n1"), host.take(), "the Pi's notification with the same ID is not mistaken for A's");

        // 3. back to laptop A: it resumes where it left off
        host.serving = A;
        NotifyStreamSession a2 = open(A, store, host);
        same("cA2", a2.cursor(), "back on A the stream resumes from A's own position");
        a2.accept("cA2", "notify", unread("dA", "n1"));
        check(host.take().isEmpty(), "A's replay of what it already delivered stays quiet");
        a2.accept("cA6", "notify", unread("dA", "n3"));
        same(Arrays.asList("post A n3"), host.take(), "and a new one sounds");
        check(!pi1.accept("cPi3", "notify", unread("dPi", "n9")) && host.take().isEmpty(), "the Pi's old connection is now stale too");
        same("cPi2", store.load(PI).cursor, "and cannot move the Pi's position");

        // 4. another laptop, B, and A paired afresh
        host.serving = B;
        check(!a2.accept("cA7", "notify", unread("dA", "n4")) && host.take().isEmpty(), "A's connection cannot act for laptop B");
        NotifyStreamSession b1 = open(B, store, host);
        check(b1.cursor() == null, "B has no position of its own yet");
        b1.accept("cB1", "notify", unread("dB", "n1"));
        same(Arrays.asList("post B n1"), host.take(), "B posts under B");
        host.serving = A2;
        NotifyStreamSession a3 = open(A2, store, host);
        check(a3.cursor() == null, "A paired again has not inherited the old pairing's position");
        same("cA6", store.load(A).cursor, "while the old pairing's is untouched");
        check(!b1.accept("cB2", "notify", unread("dB", "n2")), "B's connection is stale once A is re-paired");

        // 5. a position written as the phone switches
        host.serving = A;
        NotifyStreamSession a4 = open(A, store, host);
        same("cA6", a4.cursor(), "returning to the first pairing finds its position intact");
    }

    static void switchWhileAnEventIsBeingHandled() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeHost host = new FakeHost();
        host.serving = A;
        NotifyStreamSession session = open(A, store, host);
        session.accept(null, "snapshot", snapshot("dA", "c0"));
        host.duringPost = () -> host.serving = PI;
        session.accept("c1", "notify", unread("dA", "n1"));
        host.duringPost = null;
        check(session.stale(), "a switch in the middle of handling an event is noticed");
        same("c0", store.load(A).cursor, "and the event does not move A's position, so A replays it later");
        check(!store.load(A).seen.contains("n1"), "nor claim it as delivered");
    }

    static void connectionStaleBeforeItsFirstEvent() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeHost host = new FakeHost();
        host.serving = A;
        NotifyStreamSession session = open(A, store, host);
        host.serving = null;
        check(!session.accept("c1", "notify", unread("dA", "n1")), "with no computer served, nothing is accepted");
        host.serving = A;
        check(!session.accept("c2", "notify", unread("dA", "n2")), "and a connection stays stale; it never revives");
        check(host.take().isEmpty() && store.load(A).cursor == null, "it did nothing at all");
    }

    // ---- acknowledgements ----

    static final class FakeTransport implements NotifyAcks.Transport {
        final List<String> requests = new ArrayList<>();
        final Map<String, Integer> statusByOrigin = new HashMap<>();
        boolean offline;

        @Override public int post(NotifyScope scope, String daemonId, String state, List<String> ids) throws IOException {
            if (offline) throw new IOException("offline");
            requests.add(name(scope) + "|" + scope.token() + "|" + daemonId + "|" + state + "|" + ids);
            Integer status = statusByOrigin.get(scope.origin());
            return status == null ? 200 : status;
        }
    }

    static NotifyAcks acks(NotifyInboxStore store, FakeTransport transport, long[] now) {
        return new NotifyAcks(store, transport, () -> now[0]);
    }

    static void acknowledgementsWaitForTheirOwnComputer() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeTransport transport = new FakeTransport();
        long[] now = {1_000};
        NotifyAcks acks = acks(store, transport, now);
        acks.record(A.key(), "dA", "n1", "read");
        acks.record(A.key(), "dA", "n3", "dismissed");
        acks.record(PI.key(), "dPi", "n1", "read");

        check(acks.flush(PI), "the Pi's queue drains");
        same(Arrays.asList("Pi|token-pi|dPi|read|[n1]"), transport.requests,
                "while on the Pi only the Pi's acknowledgement is sent, with the Pi's credential");
        check(store.acks(A.key(), now[0]).size() == 2, "A's two wait untouched");
        transport.requests.clear();
        check(acks.flush(A), "back on A, its queue drains");
        same(Arrays.asList("A|token-a|dA|read|[n1]", "A|token-a|dA|dismissed|[n3]"), transport.requests,
                "A's reads and dismissals go to A, exact IDs, one state per request");
        check(acks.flush(A2) && transport.requests.size() == 2, "a different pairing of A has nothing owed and sends nothing");
        check(acks.flush(A) && transport.requests.size() == 2, "a drained queue sends nothing again");
    }

    static void offlineRetryIsSafe() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeTransport transport = new FakeTransport();
        long[] now = {1_000};
        NotifyAcks acks = acks(store, transport, now);
        acks.record(A.key(), "dA", "n1", "read");
        transport.offline = true;
        check(!acks.flush(A), "offline: the flush reports work left");
        check(store.acks(A.key(), now[0]).size() == 1, "and the acknowledgement is kept");
        transport.offline = false;
        transport.statusByOrigin.put(A.origin(), 503);
        check(!acks.flush(A) && store.acks(A.key(), now[0]).size() == 1, "a server error keeps it");
        transport.statusByOrigin.put(A.origin(), 429);
        check(!acks.flush(A) && store.acks(A.key(), now[0]).size() == 1, "so does being rate limited");
        transport.statusByOrigin.put(A.origin(), 408);
        check(!acks.flush(A) && store.acks(A.key(), now[0]).size() == 1, "and a timeout");
        transport.statusByOrigin.remove(A.origin());
        check(acks.flush(A) && store.acks(A.key(), now[0]).isEmpty(), "the first success removes it");
        int sent = transport.requests.size();
        acks.record(A.key(), "dA", "n5", "read");
        acks.record(A.key(), "dA", "n5", "read");
        check(store.acks(A.key(), now[0]).size() == 1, "the same acknowledgement queued twice is one");
        acks.flush(A);
        check(transport.requests.size() == sent + 1, "and is sent once");

        for (int status : new int[] {400, 401, 403, 404, 307}) {
            acks.record(A.key(), "dA", "x" + status, "read");
            transport.statusByOrigin.put(A.origin(), status);
            check(acks.flush(A) && store.acks(A.key(), now[0]).isEmpty(), "HTTP " + status + " will not change by asking again, so it is dropped");
        }
        transport.statusByOrigin.clear();
    }

    static void dismissalSupersedesReadAndNotTheReverse() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeTransport transport = new FakeTransport();
        long[] now = {1_000};
        NotifyAcks acks = acks(store, transport, now);
        acks.record(A.key(), "dA", "n1", "read");
        acks.record(A.key(), "dA", "n1", "dismissed");
        List<NotifyInboxStore.Ack> owed = store.acks(A.key(), now[0]);
        check(owed.size() == 1 && "dismissed".equals(owed.get(0).state), "a dismissal replaces a pending read");
        acks.record(A.key(), "dA", "n1", "read");
        check(store.acks(A.key(), now[0]).size() == 1 && "dismissed".equals(store.acks(A.key(), now[0]).get(0).state),
                "a read never weakens a pending dismissal");
        // A dismissal queued while the read was being sent must survive the read's removal.
        NotifyInboxStore.Ack read = new NotifyInboxStore.Ack(A.key(), "dA", "n2", "read", now[0]);
        store.addAck(read);
        store.addAck(new NotifyInboxStore.Ack(A.key(), "dA", "n2", "dismissed", now[0]));
        store.removeAcks(Arrays.asList(read));
        boolean kept = false;
        for (NotifyInboxStore.Ack ack : store.acks(A.key(), now[0])) kept |= "n2".equals(ack.id) && "dismissed".equals(ack.state);
        check(kept, "finishing the read leaves the newer dismissal queued");
        acks.record("", "dA", "n", "read");
        acks.record(A.key(), "", "n", "read");
        acks.record(A.key(), "dA", "", "read");
        check(store.acks(A.key(), now[0]).size() == 2, "an acknowledgement missing its computer, daemon or ID is not queued");
    }

    static void acknowledgementsAreBounded() {
        NotifyInboxStore store = new NotifyInboxStore(new MemoryBacking());
        FakeTransport transport = new FakeTransport();
        long[] now = {1_000};
        NotifyAcks acks = acks(store, transport, now);
        for (int i = 0; i < 120; i++) acks.record(A.key(), "dA", "n" + i, "read");
        check(acks.flush(A), "a long queue drains");
        same(3, transport.requests.size(), "in requests of at most " + NotifyAcks.MAX_IDS + " IDs");
        check(transport.requests.get(0).split(",").length == NotifyAcks.MAX_IDS, "the first is full");
        for (int i = 0; i < NotifyInboxStore.MAX_ACKS + 50; i++) acks.record(PI.key(), "dPi", "m" + i, "read");
        same(NotifyInboxStore.MAX_ACKS, store.acks(PI.key(), now[0]).size(), "the queue is bounded");
        check("m50".equals(store.acks(PI.key(), now[0]).get(0).id), "and sheds the oldest");
        now[0] += NotifyInboxStore.ACK_TTL_MS + 1;
        check(store.acks(PI.key(), now[0]).isEmpty(), "an acknowledgement older than its lifetime is dropped, not retried");
        acks.record(PI.key(), "dPi", "fresh", "read");
        check(store.acks(PI.key(), now[0]).size() == 1, "a new one still queues");
    }

    // ---- the HTTP half, against a real loopback server ----

    static String body(HttpExchange exchange) throws IOException {
        try (InputStream in = exchange.getRequestBody(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[512];
            int count;
            while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
            return out.toString("UTF-8");
        }
    }

    static void clientSpeaksTheAckContract() throws Exception {
        List<String> seen = new ArrayList<>();
        List<String> redirected = new ArrayList<>();
        HttpServer target = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        target.createContext("/", exchange -> {
            redirected.add(exchange.getRequestMethod() + " " + exchange.getRequestHeaders().getFirst("Authorization"));
            exchange.sendResponseHeaders(200, -1);
            exchange.close();
        });
        target.start();
        HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        int[] status = {204};
        server.createContext("/api/notifications/ack", exchange -> {
            seen.add(exchange.getRequestMethod() + " " + exchange.getRequestURI().getPath() + " auth="
                    + exchange.getRequestHeaders().getFirst("Authorization") + " type="
                    + exchange.getRequestHeaders().getFirst("Content-Type") + " body=" + body(exchange));
            if (status[0] == 307) {
                exchange.getResponseHeaders().add("Location", "http://127.0.0.1:" + target.getAddress().getPort() + "/steal");
            }
            exchange.sendResponseHeaders(status[0], -1);
            exchange.close();
        });
        server.start();
        try {
            NotifyScope scope = NotifyScope.of("http://127.0.0.1:" + server.getAddress().getPort() + "/app/", "secret-token");
            NotifyAckClient client = new NotifyAckClient();
            same(204, client.post(scope, "dA", "read", Arrays.asList("n1", "n2")), "the status is returned");
            check(seen.size() == 1 && seen.get(0).startsWith("POST /api/notifications/ack auth=Bearer secret-token type=application/json body="),
                    "a POST to the ack endpoint with the scope's own credential");
            JSONObject sent = new JSONObject(seen.get(0).substring(seen.get(0).indexOf("body=") + 5));
            JSONArray ids = sent.optJSONArray("ids");
            check("dA".equals(sent.optString("daemonId")) && "read".equals(sent.optString("state"))
                    && ids != null && ids.length() == 2 && "n1".equals(ids.optString(0, "")) && "n2".equals(ids.optString(1, "")),
                    "the body names the daemon, the state and exactly the IDs");
            status[0] = 307;
            same(307, client.post(scope, "dA", "dismissed", Arrays.asList("n3")), "a redirect is reported, not followed");
            check(redirected.isEmpty(), "so a redirect cannot carry the credential to another host");
        } finally {
            server.stop(0);
            target.stop(0);
        }
        // Nothing listening: the transport reports it as an IOException for the queue to keep the entry.
        NotifyScope dead = NotifyScope.of("http://127.0.0.1:1/app/", "t");
        boolean failed = false;
        try {
            new NotifyAckClient().post(dead, "d", "read", Arrays.asList("n"));
        } catch (IOException expected) {
            failed = true;
        }
        check(failed, "an unreachable computer is an IOException, which keeps the entry queued");
    }

    public static void main(String[] args) throws Exception {
        scopeIdentity();
        storeIsBoundedAndKeyed();
        forgettingAComputer();
        snapshotReconcilesSilently();
        notifyIsPostedOnceAndExactIdsRule();
        foreignComputerAtTheSameAddress();
        olderComputerKeepsLegacyBehaviour();
        oldPositionIsAdoptedOnce();
        laptopThenPiThenLaptopAndAnother();
        switchWhileAnEventIsBeingHandled();
        connectionStaleBeforeItsFirstEvent();
        acknowledgementsWaitForTheirOwnComputer();
        offlineRetryIsSafe();
        dismissalSupersedesReadAndNotTheReverse();
        acknowledgementsAreBounded();
        clientSpeaksTheAckContract();
        System.out.println("NOTIFY_INBOX_TOTAL_PASS " + checks);
    }
}
