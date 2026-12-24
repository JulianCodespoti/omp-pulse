package com.omppulse.app.bridge;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicLong;

/** What the one chat list is told of the other computers, and where their credentials go. */
public final class OtherChatsTest {
    private static int assertions;

    private static void check(boolean condition, String message) {
        assertions++;
        if (!condition) throw new AssertionError(message);
    }

    private static final String STUDIO = "https://studio.example", DESK = "https://desk.example";

    private static OtherChats.Computer computer(String origin, String token) {
        return new OtherChats.Computer(origin + "/app/", origin, token);
    }

    /** Computers that answer as they are told to, and a log of what they were asked. */
    private static final class Scripted implements OtherChats.Transport {
        final Map<String, OtherChats.Reply> chats = Collections.synchronizedMap(new HashMap<>());
        final List<String> log = Collections.synchronizedList(new ArrayList<>());
        volatile CountDownLatch held;

        @Override
        public OtherChats.Reply get(String url, String token, String etag) throws IOException {
            log.add(url + " " + token + " " + etag);
            CountDownLatch latch = held;
            if (latch != null) {
                try { latch.await(); } catch (InterruptedException e) { throw new IOException(e); }
            }
            if (url.endsWith(OtherChats.AWAITING)) return new OtherChats.Reply(200, null, "waiting");
            OtherChats.Reply reply = chats.get(url.substring(0, url.length() - OtherChats.CHATS.length()));
            if (reply == null) throw new IOException("no route");
            return reply;
        }
    }

    private static final class Fixture {
        final AtomicLong now = new AtomicLong(1_000);
        final Scripted net = new Scripted();
        final OtherChats chats = new OtherChats(net, now::get);

        /** Ask, let the sweep end, and give what is known then. */
        List<OtherChats.Answer> sweep(OtherChats.Computer... computers) throws Exception {
            now.addAndGet(OtherChats.SWEEP_GAP_MS);
            chats.refresh(Arrays.asList(computers));
            settle();
            return chats.answers();
        }
    }

    private static void settle() throws Exception {
        long deadline = System.nanoTime() + 10_000_000_000L;
        while (Thread.getAllStackTraces().keySet().stream().anyMatch((thread) -> "other-chats".equals(thread.getName()))) {
            if (System.nanoTime() > deadline) throw new AssertionError("the sweep did not end");
            Thread.sleep(2);
        }
    }

    private static void answers() throws Exception {
        Fixture f = new Fixture();
        f.net.chats.put(STUDIO, new OtherChats.Reply(200, "\"a\"", "chats"));
        long before = f.chats.refresh(Arrays.asList(computer(STUDIO, "s"), computer(DESK, "d")));
        check(f.chats.answers().get(0).state.equals(OtherChats.CHECKING), "nothing is known at first");
        settle();
        List<OtherChats.Answer> answers = f.chats.answers();
        check(answers.get(0).state.equals(OtherChats.ONLINE) && answers.get(0).chats.equals("chats") && answers.get(0).awaiting.equals("waiting"), "its own words");
        check(answers.get(1).state.equals(OtherChats.OFFLINE) && answers.get(1).chats == null, "one that never answered is off");
        long after = f.chats.refresh(Arrays.asList(computer(STUDIO, "s"), computer(DESK, "d")));
        check(after != before, "an answer is news");
        check(f.net.log.contains(STUDIO + OtherChats.CHATS + " s null") && f.net.log.stream().noneMatch((line) -> line.startsWith(DESK) && line.contains(" s ")),
                "each credential goes to its own computer");
        check(f.net.log.stream().noneMatch((line) -> line.startsWith(DESK + OtherChats.AWAITING)), "a computer that is off is asked once");

        f.net.log.clear();
        f.net.chats.put(STUDIO, new OtherChats.Reply(304, null, null));
        f.sweep(computer(STUDIO, "s"), computer(DESK, "d"));
        check(f.net.log.contains(STUDIO + OtherChats.CHATS + " s \"a\""), "asks only for what is new");
        check(f.chats.answers().get(0).chats.equals("chats"), "and keeps what is not");
        check(f.chats.refresh(Arrays.asList(computer(STUDIO, "s"), computer(DESK, "d"))) == after, "no news keeps its number");
    }

    private static void pace() throws Exception {
        Fixture f = new Fixture();
        f.net.chats.put(STUDIO, new OtherChats.Reply(200, null, "chats"));
        f.sweep(computer(STUDIO, "s"));
        int asked = f.net.log.size();
        for (int i = 0; i < 20; i++) f.chats.refresh(Arrays.asList(computer(STUDIO, "s")));
        settle();
        check(f.net.log.size() == asked, "a page that asks each second does not ask the computer each second");

        // Another page's computers are not made to wait for the pause after the last sweep.
        f.net.chats.put(DESK, new OtherChats.Reply(200, null, "desk"));
        f.chats.refresh(Arrays.asList(computer(DESK, "d")));
        settle();
        check(f.chats.answers().size() == 1 && "desk".equals(f.chats.answers().get(0).chats), "asked at once");
        // And what was known of the first is there when its turn comes again.
        f.chats.refresh(Arrays.asList(computer(STUDIO, "s")));
        check("chats".equals(f.chats.answers().get(0).chats), "kept across a switch");
        settle();
    }

    private static void failures() throws Exception {
        Fixture f = new Fixture();
        f.net.chats.put(STUDIO, new OtherChats.Reply(200, "\"a\"", "chats"));
        f.sweep(computer(STUDIO, "s"));
        f.net.chats.remove(STUDIO);
        check(f.sweep(computer(STUDIO, "s")).get(0).state.equals(OtherChats.ONLINE), "one lost answer is the network's");
        check(f.sweep(computer(STUDIO, "s")).get(0).state.equals(OtherChats.OFFLINE), "two are the computer's");
        f.net.chats.put(STUDIO, new OtherChats.Reply(304, null, null));
        OtherChats.Answer back = f.sweep(computer(STUDIO, "s")).get(0);
        check(back.state.equals(OtherChats.ONLINE) && back.chats.equals("chats"), "back with what it had");
        f.net.chats.put(STUDIO, new OtherChats.Reply(302, null, null));
        f.sweep(computer(STUDIO, "s"));
        check(f.sweep(computer(STUDIO, "s")).get(0).state.equals(OtherChats.OFFLINE), "a redirect is not an answer");
        f.net.chats.put(STUDIO, new OtherChats.Reply(401, null, null));
        OtherChats.Answer refused = f.sweep(computer(STUDIO, "s")).get(0);
        check(refused.state.equals(OtherChats.UNPAIRED) && refused.chats == null, "a phone it has forgotten sees none of its chats");
    }

    private static void fences() throws Exception {
        Fixture f = new Fixture();
        f.net.chats.put(STUDIO, new OtherChats.Reply(200, null, "old pairing"));
        f.net.held = new CountDownLatch(1);
        f.chats.refresh(Arrays.asList(computer(STUDIO, "old")));
        f.chats.refresh(Arrays.asList(computer(STUDIO, "new")));
        f.net.held.countDown();
        settle();
        check(f.chats.answers().get(0).chats == null, "an answer to a credential that is gone is dropped");

        f.sweep(computer(STUDIO, "new"));
        f.chats.forget(STUDIO);
        check(f.chats.answers().isEmpty(), "a forgotten computer is not in the list");
        f.net.chats.clear();
        check(f.sweep(computer(STUDIO, "new")).get(0).chats == null, "nor are its chats kept");
    }

    /** The real transport against a loopback server. */
    private static void transport() throws Exception {
        List<String> seen = Collections.synchronizedList(new ArrayList<>());
        HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/ok", (exchange) -> {
            seen.add(exchange.getRequestHeaders().getFirst("Authorization") + " " + exchange.getRequestHeaders().getFirst("If-None-Match"));
            byte[] body = "{\"title\":\"Zürich\"}".getBytes("UTF-8");
            exchange.getResponseHeaders().add("ETag", "\"t\"");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.createContext("/moved", (exchange) -> {
            exchange.getResponseHeaders().add("Location", "/ok");
            exchange.sendResponseHeaders(302, -1);
            exchange.close();
        });
        server.createContext("/endless", (exchange) -> {
            exchange.sendResponseHeaders(200, 0);
            try {
                byte[] block = new byte[64 * 1024];
                for (int i = 0; i < 64; i++) exchange.getResponseBody().write(block);
            } catch (IOException hungUp) {
                // What the test wants.
            }
            exchange.close();
        });
        server.start();
        try {
            String base = "http://127.0.0.1:" + server.getAddress().getPort();
            OtherChats.Reply reply = OtherChats.fetch(base + "/ok", "secret", "\"old\"");
            check(reply.status == 200 && reply.body.equals("{\"title\":\"Zürich\"}") && reply.etag.equals("\"t\""), "body and tag");
            check(seen.equals(Arrays.asList("Bearer secret \"old\"")), "credential and tag are sent: " + seen);
            check(OtherChats.fetch(base + "/moved", "secret", null).status == 302 && seen.size() == 1, "a redirect takes the credential nowhere");
            boolean refused = false;
            try { OtherChats.fetch(base + "/endless", "secret", null); } catch (IOException e) { refused = true; }
            check(refused, "an answer without end is cut");
        } finally {
            server.stop(0);
        }
    }

    public static void main(String[] args) throws Exception {
        answers();
        pace();
        failures();
        fences();
        transport();
        System.out.println("other chats: " + assertions + " checks");
    }
}
