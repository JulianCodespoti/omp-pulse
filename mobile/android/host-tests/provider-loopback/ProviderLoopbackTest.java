package com.omppulse.app.bridge;

import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

public final class ProviderLoopbackTest {
    public static void main(String[] args) throws Exception {
        int port;
        try (ServerSocket reservation = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            port = reservation.getLocalPort();
        }
        String base = "http://localhost:" + port;
        String url = "https://provider.test/authorize?state=match-this&redirect_uri="
                + URLEncoder.encode(base + "/callback", StandardCharsets.UTF_8);
        List<String> delivered = new ArrayList<>();
        String query = "?code=one%23two&state=match-this";
        try (ProviderLoopback receiver = new ProviderLoopback(url)) {
            receiver.start(callback -> {
                synchronized (delivered) { delivered.add(callback); }
                return true;
            });
            check(request(port, "GET /wrong" + query).startsWith("HTTP/1.1 400"));
            check(request(port, "GET /callback?code=one&state=older").startsWith("HTTP/1.1 400"));
            check(request(port, "POST /callback" + query).startsWith("HTTP/1.1 400"));
            check(request(port, "GET /callback?code=one&state=match-this&state=older").startsWith("HTTP/1.1 400"));
            String authorized = request(port, "GET /callback" + query);
            check(authorized.startsWith("HTTP/1.1 200"));
            check(authorized.contains("omppulse://provider-login"));
            check(!authorized.contains("one%23two"));
            synchronized (delivered) { check(delivered.equals(List.of(base + "/callback" + query))); }
        }
        System.out.println("ProviderLoopback: rejects unrelated requests and forwards only the matching callback");
    }

    private static String request(int port, String request) throws Exception {
        try (Socket socket = new Socket("127.0.0.1", port)) {
            socket.setSoTimeout(2_000);
            socket.getOutputStream().write((request + " HTTP/1.1\r\nHost: localhost:" + port + "\r\n\r\n")
                    .getBytes(StandardCharsets.US_ASCII));
            return new String(socket.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    private static void check(boolean condition) {
        if (!condition) throw new AssertionError("Wrong callback result");
    }
}
