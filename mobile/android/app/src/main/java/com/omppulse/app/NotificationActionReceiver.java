package com.omppulse.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.util.Log;
import androidx.core.app.RemoteInput;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * Notification replies enter the same durable native queue as both WebViews. Every action acts for
 * the computer the notification came from ({@link NotificationOrigin}), never for whichever is
 * current when the user taps: after a switch the action is refused, not redirected.
 */
public final class NotificationActionReceiver extends BroadcastReceiver {
    private static final String TAG = "OmpNotifyAction";
    public static final String ACTION_STOP = "com.omppulse.app.notification.STOP";
    public static final String ACTION_REPLY = "com.omppulse.app.notification.REPLY";
    /** One-tap structured dialog answer (Approve / Deny / choice) from the shade. */
    public static final String ACTION_ANSWER = "com.omppulse.app.notification.ANSWER";
    /** Inline RemoteInput text answer to an input/free-text ask dialog from the shade. */
    public static final String ACTION_ANSWER_TEXT = "com.omppulse.app.notification.ANSWER_TEXT";
    /** The user swiped an inbox notification away. */
    public static final String ACTION_DISMISS = "com.omppulse.app.notification.DISMISS";
    public static final String EXTRA_SESSION_PATH = "sessionPath";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";
    public static final String EXTRA_KIND = "kind";
    public static final String EXTRA_TAG = "tag";
    public static final String EXTRA_REPLY_TEXT = "replyText";
    public static final String EXTRA_REQUEST_ID = "requestId";
    public static final String EXTRA_ANSWER_RESPONSE = "answerResponse";
    public static final String EXTRA_ANSWER_LABEL = "answerLabel";
    public static final String EXTRA_REPLY_KIND = "replyKind";
    public static final String EXTRA_QUESTION_ID = "questionId";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (ACTION_DISMISS.equals(action)) {
            dismissed(context.getApplicationContext(), NotificationOrigin.from(intent), goAsync());
            return;
        }
        boolean isAnswer = ACTION_ANSWER.equals(action) || ACTION_ANSWER_TEXT.equals(action);
        if (!ACTION_STOP.equals(action) && !ACTION_REPLY.equals(action) && !isAnswer) return;
        String path = intent.getStringExtra(EXTRA_SESSION_PATH);
        if (path == null || path.isEmpty()) return;
        String text = null;
        if (ACTION_REPLY.equals(action) || ACTION_ANSWER_TEXT.equals(action)) {
            Bundle results = RemoteInput.getResultsFromIntent(intent);
            CharSequence input = results == null ? null : results.getCharSequence(EXTRA_REPLY_TEXT);
            if (input == null || input.toString().trim().isEmpty()) return;
            text = input.toString().trim();
        }
        final String reply = text;
        Context app = context.getApplicationContext();
        NotificationOrigin origin = NotificationOrigin.from(intent);
        // Resolve the scope belonging to the notification's own computer origin so
        // multi-computer notifications can be answered even while viewing another machine.
        NotifyScope resolved = resolveScope(app, origin);
        PendingResult pending = goAsync();
        new Thread(() -> {
            try {
                if (!NotifyScope.permits(origin == null ? null : origin.scopeKey, resolved)) {
                    throw new IllegalStateException(ACTION_REPLY.equals(action)
                            ? "This notification is from another computer; the reply was not sent"
                            : isAnswer
                            ? "This notification is from another computer; the answer was not sent"
                            : "This notification is from another computer; stop was not sent");
                }
                if (ACTION_REPLY.equals(action)) {
                    if (resolved == null)
                        throw new IllegalStateException("Device is not paired; reply was not saved");
                    // NativeOutbox targets the active scope; if this reply is for another
                    // paired computer, post directly to its /api/prompt endpoint.
                    NotifyScope active = NotifyInbox.currentScope(app);
                    if (active != null && active.equals(resolved)) {
                        JSONObject command = new JSONObject()
                                .put("commandId", UUID.randomUUID().toString())
                                .put("namespace", NativeOutbox.namespace(resolved.token()))
                                .put("sessionPath", path).put("text", reply)
                                .put("createdAt", System.currentTimeMillis())
                                .put("title", intent.getStringExtra(EXTRA_TITLE))
                                .put("body", intent.getStringExtra(EXTRA_BODY))
                                .put("kind", intent.getStringExtra(EXTRA_KIND))
                                .put("tag", intent.getStringExtra(EXTRA_TAG));
                        NativeOutbox.enqueueNotification(app, command, false);
                    } else {
                        String err = sendPromptDirect(resolved, path, reply);
                        if (err != null) throw new IllegalStateException(err);
                    }
                    // Answering it is reading it.
                    if (origin != null && origin.hasEntry()) {
                        NotifyInbox.record(app, origin.scopeKey, origin.daemonId, origin.notificationId,
                                NotifyInboxStore.STATE_READ);
                        NotifyInbox.flushAsync(app);
                    }
                    feedback(app, intent, path, reply, null);
                } else if (isAnswer) {
                    String requestId = intent.getStringExtra(EXTRA_REQUEST_ID);
                    JSONObject responseObj;
                    String label;
                    if (ACTION_ANSWER.equals(action)) {
                        String rawResp = intent.getStringExtra(EXTRA_ANSWER_RESPONSE);
                        if (requestId == null || requestId.isEmpty() || rawResp == null) {
                            throw new IllegalStateException("Missing dialog answer payload");
                        }
                        responseObj = new JSONObject(rawResp);
                        label = intent.getStringExtra(EXTRA_ANSWER_LABEL);
                        if (label == null || label.isEmpty()) label = "Answered";
                    } else {
                        if (requestId == null || requestId.isEmpty()) {
                            throw new IllegalStateException("Missing dialog request id");
                        }
                        String replyKind = intent.getStringExtra(EXTRA_REPLY_KIND);
                        if ("ask".equals(replyKind)) {
                            String qid = intent.getStringExtra(EXTRA_QUESTION_ID);
                            org.json.JSONArray arr = new org.json.JSONArray()
                                    .put(new JSONObject().put("id", qid == null ? "" : qid).put("customInput", reply));
                            responseObj = new JSONObject().put("answers", arr);
                        } else {
                            responseObj = new JSONObject().put("value", reply);
                        }
                        label = reply;
                    }
                    String err = sendDialogAnswer(resolved, path, requestId, responseObj);
                    if (err == null && origin != null && origin.hasEntry()) {
                        NotifyInbox.record(app, origin.scopeKey, origin.daemonId, origin.notificationId,
                                NotifyInboxStore.STATE_READ);
                        NotifyInbox.flushAsync(app);
                    }
                    feedback(app, intent, path, label, err);
                } else {
                    feedback(app, intent, path, null, sendStop(resolved, path));
                }
            } catch (Exception error) {
                Log.w(TAG, "Notification action failed", error);
                feedback(app, intent, path, reply, readable(error));
            } finally {
                pending.finish();
            }
        }, "omp-notification-action").start();
    }

    private static NotifyScope resolveScope(Context app, NotificationOrigin origin) {
        NotifyScope active = NotifyInbox.currentScope(app);
        if (origin == null || origin.scopeKey == null || origin.scopeKey.isEmpty()) return active;
        if (NotifyScope.permits(origin.scopeKey, active)) return active;
        String originUrl = NotifyScope.originOfKey(origin.scopeKey);
        if (originUrl == null) return active;
        // Phone mode loopback daemon
        if (originUrl.startsWith("http://127.0.0.1")) {
            String phoneToken = TokenStore.getTokenFor(app, TokenStore.SCOPE_PHONE);
            NotifyScope phoneScope = NotifyScope.of(originUrl, phoneToken);
            if (NotifyScope.permits(origin.scopeKey, phoneScope)) return phoneScope;
        }
        String savedToken = TokenStore.getTokenForOrigin(app, originUrl);
        NotifyScope savedScope = NotifyScope.of(originUrl, savedToken);
        return NotifyScope.permits(origin.scopeKey, savedScope) ? savedScope : active;
    }

    private static String sendDialogAnswer(NotifyScope scope, String path, String requestId, JSONObject responseObj) throws Exception {
        if (scope == null) return "Device is not paired; answer was not sent";
        JSONObject payload = new JSONObject()
                .put("sessionPath", path)
                .put("requestId", requestId)
                .put("response", responseObj);
        return postJson(scope, "/api/panes/answer", payload, "Server did not accept the answer");
    }

    private static String sendPromptDirect(NotifyScope scope, String path, String text) throws Exception {
        if (scope == null) return "Device is not paired; reply was not sent";
        JSONObject payload = new JSONObject()
                .put("commandId", UUID.randomUUID().toString())
                .put("sessionPath", path)
                .put("text", text);
        return postJson(scope, "/api/prompt", payload, "Server did not accept the reply");
    }

    private static String postJson(NotifyScope scope, String endpoint, JSONObject bodyObj, String fallbackErr) throws Exception {
        URL url = new URL(scope.apiBase() + endpoint);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(12000);
            connection.setRequestProperty("Authorization", "Bearer " + scope.token());
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setDoOutput(true);
            byte[] payload = bodyObj.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(payload);
            }
            int status = connection.getResponseCode();
            String body = read(connection, status);
            if (status < 200 || status >= 300) {
                try {
                    String errMsg = new JSONObject(body).optString("error", "");
                    if (!errMsg.isEmpty()) return errMsg;
                } catch (Exception ignored) {}
                return "HTTP " + status + ": " + body;
            }
            JSONObject result = new JSONObject(body);
            return result.optBoolean("ok", false) ? null
                    : result.optString("error", fallbackErr);
        } finally {
            connection.disconnect();
        }
    }

    /**
     * The user swiped an inbox notification away. Queued durably first, so a swipe with no
     * connection is told to the computer later; a swipe made on another computer's notification is
     * kept for that computer rather than sent to this one.
     */
    private static void dismissed(Context app, NotificationOrigin origin, PendingResult pending) {
        if (origin == null || !origin.hasEntry()) {
            pending.finish();
            return;
        }
        new Thread(() -> {
            try {
                NotifyInbox.record(app, origin.scopeKey, origin.daemonId, origin.notificationId,
                        NotifyInboxStore.STATE_DISMISSED);
                NotifyInbox.flushAsync(app);
            } catch (RuntimeException error) {
                Log.w(TAG, "Dismissal was not recorded", error);
            } finally {
                pending.finish();
            }
        }, "omp-notification-dismiss").start();
    }

    private static void feedback(Context context, Intent intent, String path, String reply, String error) {
        NotificationHelper.actionResult(context, path, intent.getStringExtra(EXTRA_TITLE),
                intent.getStringExtra(EXTRA_BODY), intent.getStringExtra(EXTRA_KIND),
                intent.getStringExtra(EXTRA_TAG), reply, error, NotificationOrigin.from(intent));
    }

    /** Migrate old preferences only after native persistence succeeds. */
    public static void retryPending(Context context) {
        NativeOutbox.initialize(context);
    }

    private static String sendStop(NotifyScope scope, String path) throws Exception {
        if (scope == null) return "Device is not paired; stop was not sent";
        URL url = new URL(scope.apiBase() + "/api/abort");
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(10000);
            connection.setRequestProperty("Authorization", "Bearer " + scope.token());
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setDoOutput(true);
            byte[] payload = new JSONObject()
                    .put("sessionPath", path)
                    .put("restoreQueue", true)
                    .toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(payload);
            }
            int status = connection.getResponseCode();
            String body = read(connection, status);
            if (status < 200 || status >= 300) return "HTTP " + status + ": " + body;
            JSONObject result = new JSONObject(body);
            return result.optBoolean("ok", false) ? null
                    : result.optString("error", "Server did not confirm the stop request");
        } finally {
            connection.disconnect();
        }
    }

    private static String read(HttpURLConnection connection, int status) throws Exception {
        InputStream input = status < 400 ? connection.getInputStream() : connection.getErrorStream();
        if (input == null) return "";
        try (InputStream stream = input; ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[1024];
            int count;
            while ((count = stream.read(buffer)) != -1) {
                if (bytes.size() + count > 16384) throw new IllegalStateException("Server response too large");
                bytes.write(buffer, 0, count);
            }
            return bytes.toString("UTF-8");
        }
    }

    private static String readable(Exception error) {
        String message = error.getMessage();
        if (message == null || message.trim().isEmpty()) return "Notification action failed";
        return message.length() > 180 ? message.substring(0, 180) : message;
    }
}
