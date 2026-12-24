package com.omppulse.app.bridge;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The newest chats of the computers this phone is paired with and is not showing, so that one
 * list can hold them all. A page can read only the computer that served it: 42 of 57 starts of
 * the app were somebody going to look at another computer, and a quarter of them came back
 * within 46 seconds (one phone, 42 hours).
 *
 * Reads happen only when a page asks, on short-lived background threads, one sweep at a time;
 * nothing is scheduled. What was read stays for the life of the process, so the list of the
 * computer that somebody has just left is there on the first frame of the next one.
 *
 * INVARIANT: all state sits under {@link #lock}. A credential goes to the origin it was paired
 * with and nowhere else (redirects are refused), and is never part of what a page is given. An
 * answer counts only while the credential it was read with is still the computer's.
 */
final class OtherChats {
    static final String CHECKING = "checking";
    static final String ONLINE = "online";
    static final String OFFLINE = "offline";
    /** The computer refuses this phone's credential. */
    static final String UNPAIRED = "unpaired";

    /** Time between the end of one sweep and the start of the next while a page keeps asking. */
    static final long SWEEP_GAP_MS = 4000;
    static final int MAX_WORKERS = 4;
    /** Fifty rows are about 80 KB; an answer past this is not a chat list. */
    static final int MAX_BYTES = 2 * 1024 * 1024;
    static final String CHATS = "/api/sessions?limit=50";
    static final String AWAITING = "/api/awaiting";
    /** One lost answer on a phone network is not a computer that is off. */
    static final int FAILURES_UNTIL_OFFLINE = 2;
    private static final int CONNECT_TIMEOUT_MS = 4000;
    private static final int READ_TIMEOUT_MS = 8000;

    /** A saved computer with the credential this phone has for it. */
    static final class Computer {
        final String url;
        final String origin;
        final String token;

        Computer(String url, String origin, String token) {
            this.url = url;
            this.origin = origin;
            this.token = token;
        }

        private boolean same(Computer other) {
            return url.equals(other.url) && token.equals(other.token);
        }
    }

    /** What a computer last said. {@code chats} and {@code awaiting} are its own JSON, or null. */
    static final class Answer {
        final String url;
        final String state;
        final String chats;
        final String awaiting;

        private Answer(String url, Known known) {
            this.url = url;
            this.state = known.state;
            this.chats = known.chats;
            this.awaiting = known.awaiting;
        }
    }

    static final class Reply {
        final int status;
        final String etag;
        final String body;

        Reply(int status, String etag, String body) {
            this.status = status;
            this.etag = etag;
            this.body = body;
        }
    }

    interface Transport {
        Reply get(String url, String token, String etag) throws IOException;
    }

    // Laptop-only Android 22–23 predates java.util.function.
    interface Clock {
        long now();
    }

    private static final class Known {
        final String token;
        String state = CHECKING;
        String chats;
        String chatsTag;
        String awaiting;
        int failures;

        Known(String token) {
            this.token = token;
        }
    }

    private final Transport transport;
    private final Clock clock;
    private final Object lock = new Object();
    private final Map<String, Known> known = new HashMap<>();
    private List<Computer> asked = new ArrayList<>();
    private final List<Computer> queue = new ArrayList<>();
    private int live;
    /** Another page, or another pairing: do not wait for the gap. */
    private boolean due;
    private long finishedAt;
    private long revision;

    OtherChats(Transport transport, Clock clock) {
        this.transport = transport;
        this.clock = clock;
    }

    /**
     * Starts a sweep of {@code computers} when none is running and the last one is old enough.
     * Never blocks on the network. Returns the number of the present answers: the same number
     * is the same answers.
     */
    long refresh(List<Computer> computers) {
        synchronized (lock) {
            boolean changed = asked.size() != computers.size();
            for (int i = 0; !changed && i < computers.size(); i++) changed = !asked.get(i).same(computers.get(i));
            if (changed) {
                asked = new ArrayList<>(computers);
                due = true;
                revision++;
            }
            for (Computer computer : computers) {
                Known now = known.get(computer.origin);
                if (now == null || !now.token.equals(computer.token)) known.put(computer.origin, new Known(computer.token));
            }
            if (live == 0 && !asked.isEmpty() && (due || clock.now() - finishedAt >= SWEEP_GAP_MS)) start();
            return revision;
        }
    }

    /** The present answers for the computers last asked about, in their order. */
    List<Answer> answers() {
        synchronized (lock) {
            List<Answer> out = new ArrayList<>();
            for (Computer computer : asked) out.add(new Answer(computer.url, known.get(computer.origin)));
            return out;
        }
    }

    /** Drop what is known of a computer the phone has forgotten. */
    void forget(String origin) {
        synchronized (lock) {
            known.remove(origin);
            List<Computer> left = new ArrayList<>();
            for (Computer computer : asked) if (!computer.origin.equals(origin)) left.add(computer);
            if (left.size() == asked.size()) return;
            asked = left;
            revision++;
        }
    }

    // Caller holds lock, and no worker is alive.
    private void start() {
        due = false;
        queue.clear();
        queue.addAll(asked);
        int wanted = Math.min(MAX_WORKERS, queue.size());
        while (live < wanted) {
            Thread worker = new Thread(this::work, "other-chats");
            worker.setDaemon(true);
            worker.start();
            live++;
        }
    }

    private void work() {
        try {
            while (true) {
                Computer computer;
                String tag;
                synchronized (lock) {
                    if (queue.isEmpty()) return;
                    computer = queue.remove(0);
                    Known now = known.get(computer.origin);
                    if (now == null || !now.token.equals(computer.token)) continue;
                    tag = now.chatsTag;
                }
                Reply chats = ask(computer, CHATS, tag);
                boolean answered = chats != null && (chats.status == 200 || chats.status == 304);
                Reply awaiting = answered ? ask(computer, AWAITING, null) : null;
                synchronized (lock) {
                    Known now = known.get(computer.origin);
                    if (now != null && now.token.equals(computer.token) && take(now, chats, awaiting)) revision++;
                }
            }
        } finally {
            synchronized (lock) {
                live--;
                if (live == 0) finishedAt = clock.now();
            }
        }
    }

    private Reply ask(Computer computer, String path, String tag) {
        try {
            return transport.get(computer.origin + path, computer.token, tag);
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    /** Caller holds lock. True when what a page would show has changed. */
    private static boolean take(Known now, Reply chats, Reply awaiting) {
        String state = now.state;
        String chatsBefore = now.chats;
        String awaitingBefore = now.awaiting;
        int status = chats == null ? 0 : chats.status;
        if (status == 200 || (status == 304 && now.chats != null)) {
            now.failures = 0;
            now.state = ONLINE;
            if (status == 200) {
                now.chats = chats.body;
                now.chatsTag = chats.etag;
            }
            if (awaiting != null && awaiting.status == 200) now.awaiting = awaiting.body;
        } else if (status == 401 || status == 403) {
            now.state = UNPAIRED;
            now.chats = now.chatsTag = now.awaiting = null;
        } else if (++now.failures >= FAILURES_UNTIL_OFFLINE || now.chats == null) {
            // The rows stay known: they are back with its first answer, which may be a 304.
            now.state = OFFLINE;
        }
        return !state.equals(now.state) || !equal(chatsBefore, now.chats) || !equal(awaitingBefore, now.awaiting);
    }

    private static boolean equal(String a, String b) {
        return a == null ? b == null : a.equals(b);
    }

    static Reply fetch(String url, String token, String etag) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) URI.create(url).toURL().openConnection();
        try {
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            // A redirect would carry the credential to another host.
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("X-Requested-With", "omp-pulse-android");
            if (etag != null) conn.setRequestProperty("If-None-Match", etag);
            int status = conn.getResponseCode();
            if (status != 200) return new Reply(status, null, null);
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] buffer = new byte[16 * 1024];
                for (int n; (n = in.read(buffer)) != -1; ) {
                    if (body.size() + n > MAX_BYTES) throw new IOException("answer too long");
                    body.write(buffer, 0, n);
                }
            }
            return new Reply(status, conn.getHeaderField("ETag"), body.toString("UTF-8"));
        } finally {
            conn.disconnect();
        }
    }
}
