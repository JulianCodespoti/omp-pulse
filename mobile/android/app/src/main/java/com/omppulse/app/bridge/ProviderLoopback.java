package com.omppulse.app.bridge;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

/** One state-bound browser callback for omp running on a paired computer. */
final class ProviderLoopback implements AutoCloseable {
    private static final int CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
    private static final int REQUEST_TIMEOUT_MS = 2_000;
    private static final int MAX_LINE = 16 * 1024;
    private final URI redirect;
    private final String state;
    private final ServerSocket listener;

    interface Forward {
        boolean send(String callback);
    }

    ProviderLoopback(String authorizationUrl) throws IOException {
        URI authorization = URI.create(authorizationUrl);
        String target = parameter(authorization, "redirect_uri");
        state = parameter(authorization, "state");
        if (!"https".equals(authorization.getScheme()) || authorization.getHost() == null
                || authorization.getRawUserInfo() != null || target == null || state == null || state.isEmpty()) {
            throw new IllegalArgumentException("Missing authorization callback");
        }
        redirect = URI.create(target);
        String host = redirect.getHost();
        int port = redirect.getPort();
        if (!"http".equals(redirect.getScheme()) || port < 1024 || port > 65535
                || redirect.getRawUserInfo() != null || redirect.getRawQuery() != null
                || redirect.getRawFragment() != null || redirect.getRawPath().isEmpty()
                || !("localhost".equals(host) || "127.0.0.1".equals(host) || "[::1]".equals(host))) {
            throw new IllegalArgumentException("Not a loopback callback");
        }
        String bindAddress = "[::1]".equals(host) ? "::1" : "127.0.0.1";
        listener = new ServerSocket(port, 4, InetAddress.getByName(bindAddress));
    }

    void start(Forward forward) {
        Thread receiver = new Thread(() -> receive(forward), "omp-provider-callback");
        receiver.setDaemon(true);
        receiver.start();
    }

    private void receive(Forward forward) {
        long deadline = after(CALLBACK_TIMEOUT_MS);
        try (ServerSocket server = listener) {
            while (!server.isClosed()) {
                server.setSoTimeout(remaining(deadline));
                Socket browser = server.accept();
                boolean received = false;
                try (Socket connection = browser) {
                    URI callback = readCallback(connection);
                    if (callback == null) {
                        reply(connection, 400, "This browser request does not match the current sign-in.");
                    } else {
                        received = true;
                        boolean delivered = forward.send(callback.toASCIIString());
                        reply(connection, delivered ? 200 : 502, delivered
                                ? "The browser response reached your computer. Return to Pulse to check sign-in."
                                : "The computer did not accept this response. Start a new sign-in in Pulse.");
                    }
                } catch (IOException ignored) {
                    // A stray or abandoned connection must not consume the provider's callback.
                }
                if (received) return;
            }
        } catch (IOException ignored) {
            // Cancelled, timed out, or the browser closed the socket. Never log callback URLs.
        }
    }

    private URI readCallback(Socket browser) {
        try {
            long deadline = after(REQUEST_TIMEOUT_MS);
            InputStream in = new BufferedInputStream(browser.getInputStream());
            String[] request = readLine(browser, in, deadline).split(" ", 3);
            for (int n = 0; !readLine(browser, in, deadline).isEmpty(); n++) {
                if (n >= 48) return null;
            }
            if (request.length != 3 || !"GET".equals(request[0])) return null;
            URI path = URI.create(request[1]);
            if (path.isAbsolute() || path.getRawAuthority() != null || path.getRawFragment() != null
                    || !redirect.getRawPath().equals(path.getRawPath()) || !state.equals(parameter(path, "state"))) {
                return null;
            }
            boolean code = nonEmpty(parameter(path, "code"));
            boolean error = nonEmpty(parameter(path, "error"));
            return code == error ? null : redirect.resolve(path);
        } catch (IOException | IllegalArgumentException ignored) {
            return null;
        }
    }

    private static boolean nonEmpty(String value) {
        return value != null && !value.isEmpty();
    }

    private static String parameter(URI uri, String key) throws IOException {
        String query = uri.getRawQuery();
        if (query == null) return null;
        String result = null;
        for (String item : query.split("&")) {
            int split = item.indexOf('=');
            if (split < 0 || !key.equals(URLDecoder.decode(item.substring(0, split), "UTF-8"))) continue;
            if (result != null) return null;
            result = URLDecoder.decode(item.substring(split + 1), "UTF-8");
        }
        return result;
    }

    private static long after(int millis) {
        return System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(millis);
    }

    private static int remaining(long deadline) throws IOException {
        long nanos = deadline - System.nanoTime();
        if (nanos <= 0) throw new IOException("Callback timed out");
        return (int) Math.max(1, TimeUnit.NANOSECONDS.toMillis(nanos));
    }

    private static String readLine(Socket browser, InputStream in, long deadline) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        while (line.size() < MAX_LINE) {
            browser.setSoTimeout(remaining(deadline));
            int next = in.read();
            if (next == '\n') return line.toString("US-ASCII");
            if (next < 0) break;
            if (next != '\r') line.write(next);
        }
        throw new IOException("Incomplete callback request");
    }

    private static void reply(Socket browser, int status, String message) throws IOException {
        byte[] body = ("<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">"
                + "<title>Pulse sign-in</title><p>" + message + "</p>"
                + "<p><a href=\"omppulse://provider-login\">Return to Pulse</a></p>").getBytes(StandardCharsets.UTF_8);
        browser.getOutputStream().write(("HTTP/1.1 " + status + " Response\r\nContent-Type: text/html; charset=utf-8\r\n"
                + "Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\n"
                + "Connection: close\r\nContent-Length: " + body.length + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        browser.getOutputStream().write(body);
    }

    @Override public void close() {
        try {
            listener.close();
        } catch (IOException ignored) {
            // It may already have closed after delivering the callback.
        }
    }
}
