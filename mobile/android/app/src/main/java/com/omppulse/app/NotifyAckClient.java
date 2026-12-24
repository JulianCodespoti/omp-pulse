package com.omppulse.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.List;

/** {@code POST /api/notifications/ack}: the HTTP half of {@link NotifyAcks}, and other short messages to a computer. */
final class NotifyAckClient implements NotifyAcks.Transport {
    static final String PATH = "/api/notifications/ack";
    private static final int CONNECT_TIMEOUT_MS = 8_000;
    private static final int READ_TIMEOUT_MS = 10_000;

    @Override
    public int post(NotifyScope scope, String daemonId, String state, List<String> ids) throws IOException {
        byte[] body;
        try {
            JSONArray list = new JSONArray();
            for (String id : ids) list.put(id);
            body = new JSONObject().put("daemonId", daemonId).put("ids", list).put("state", state)
                    .toString().getBytes(StandardCharsets.UTF_8);
        } catch (JSONException e) {
            throw new IOException("ack body", e);
        }
        return post(scope, PATH, body);
    }

    /** Send one JSON body to {@code path} on the computer of {@code scope}. Returns the HTTP status. */
    static int post(NotifyScope scope, String path, byte[] body) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) URI.create(scope.apiBase() + path).toURL().openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            // A redirect would carry the credential to another host.
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setRequestProperty("Authorization", "Bearer " + scope.token());
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("X-Requested-With", "omp-pulse-android");
            connection.setDoOutput(true);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(body);
            }
            int status = connection.getResponseCode();
            InputStream stream = status < 400 ? connection.getInputStream() : connection.getErrorStream();
            if (stream != null) stream.close();
            return status;
        } finally {
            connection.disconnect();
        }
    }
}
