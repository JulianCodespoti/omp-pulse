package com.omppulse.app;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.OutcomeReceiver;
import android.telecom.CallAttributes;
import android.telecom.CallControl;
import android.telecom.CallControlCallback;
import android.telecom.CallEndpoint;
import android.telecom.CallEventCallback;
import android.telecom.CallException;
import android.telecom.DisconnectCause;
import android.telecom.PhoneAccount;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;

import java.util.Collections;
import java.util.List;
import java.util.concurrent.Executor;
import java.util.function.Consumer;

/**
 * The voice call as Android sees it. Registered with Telecom, it shows on a
 * car's screen, uses the car's speaker and microphone, obeys its hang-up
 * button and gives way to a real phone call. {@link CallService} keeps the
 * microphone while the screen is locked. The page still carries the audio
 * (web/src/runtime/voice-call.ts); this class never touches it.
 *
 * Main thread only. One call at a time: a new one ends the old.
 */
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
final class TelecomCall implements CallControlCallback, CallEventCallback {
    private static final String TAG = "OmpCall";
    /** What a car shows as the other party. */
    static final String NAME = "omp";

    interface Listener {
        void onStarted();
        /** Android refused the call; nothing further follows. */
        void onRefused(String message);
        /** The car, the notification or another call ended it; nothing further follows. */
        void onEnded();
        void onMuted(boolean muted);
        void onRoutes(List<CallEndpoint> options, CallEndpoint current);
    }

    private static TelecomCall current;

    private final Context app;
    private final Executor main;
    private Listener listener;
    private CallControl control;
    private boolean connected;
    private boolean muted;
    private boolean routed;
    private List<CallEndpoint> options = Collections.emptyList();
    private CallEndpoint route;

    static boolean active() {
        return current != null;
    }

    /** The notification's Hang up, or the app swiped away. */
    static void hangUp() {
        if (current != null) current.finish(true);
    }

    TelecomCall(Context context, Listener listener) {
        this.app = context.getApplicationContext();
        this.main = ContextCompat.getMainExecutor(app);
        this.listener = listener;
    }

    /** The listener may be told of a refusal before this returns. */
    void start() {
        hangUp();
        current = this;
        try {
            // First: Telecom wants the call's notification within seconds of addCall.
            ContextCompat.startForegroundService(app, new Intent(app, CallService.class));
            TelecomManager telecom = app.getSystemService(TelecomManager.class);
            PhoneAccountHandle account = new PhoneAccountHandle(new ComponentName(app, CallService.class), "voice");
            telecom.registerPhoneAccount(PhoneAccount.builder(account, app.getString(R.string.app_name))
                    .setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED
                            | PhoneAccount.CAPABILITY_SUPPORTS_TRANSACTIONAL_OPERATIONS)
                    .build());
            CallAttributes attributes = new CallAttributes.Builder(account, CallAttributes.DIRECTION_OUTGOING,
                    NAME, Uri.fromParts("sip", "omp", null))
                    .setCallType(CallAttributes.AUDIO_CALL)
                    .build();
            telecom.addCall(attributes, main, new OutcomeReceiver<CallControl, CallException>() {
                @Override
                public void onResult(CallControl result) {
                    control = result;
                    // Ended while Telecom was still answering.
                    if (listener == null) disconnect();
                    else listener.onStarted();
                }

                @Override
                public void onError(@NonNull CallException error) {
                    Log.w(TAG, "call refused: " + error.getCode());
                    refuse(error.getCode() == CallException.CODE_CANNOT_HOLD_CURRENT_ACTIVE_CALL
                            ? "Finish your phone call first." : "Android couldn’t start the call.");
                }
            }, this, this);
        } catch (RuntimeException error) {
            Log.w(TAG, "call not registered", error);
            refuse("Android couldn’t start the call.");
        }
    }

    /** The page's audio is flowing. */
    void connected() {
        connected = true;
        if (control == null) return;
        control.setActive(main, outcome("activate"));
        preferSpeaker();
    }

    void end() {
        finish(false);
    }

    void setMuted(boolean value) {
        muted = value;
        // Android 14 has no way to tell Telecom; the page mutes its own audio either way.
        if (control != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            control.requestMuteState(value, main, outcome("mute"));
        }
    }

    void setRoute(String id) {
        for (CallEndpoint option : options) {
            if (option.getIdentifier().toString().equals(id)) request(option);
        }
    }

    private void request(CallEndpoint endpoint) {
        if (control == null) return;
        routed = true;
        control.requestCallEndpointChange(endpoint, main, outcome("route"));
    }

    /** Telecom starts a call at the ear; without a headset or a car this one is held in the hand. */
    private void preferSpeaker() {
        if (routed || !connected || route == null || route.getEndpointType() != CallEndpoint.TYPE_EARPIECE) return;
        for (CallEndpoint option : options) {
            if (option.getEndpointType() == CallEndpoint.TYPE_SPEAKER) {
                request(option);
                return;
            }
        }
    }

    private void refuse(String message) {
        Listener told = listener;
        close();
        if (told != null) told.onRefused(message);
    }

    private void finish(boolean tell) {
        Listener told = listener;
        close();
        disconnect();
        if (tell && told != null) told.onEnded();
    }

    private void close() {
        listener = null;
        if (current != this) return;
        current = null;
        app.stopService(new Intent(app, CallService.class));
        OmpShellActivity.callEnded();
    }

    private void disconnect() {
        CallControl held = control;
        control = null;
        if (held != null) {
            held.disconnect(new DisconnectCause(DisconnectCause.LOCAL), main, outcome("disconnect"));
        }
    }

    private static OutcomeReceiver<Void, CallException> outcome(String action) {
        return new OutcomeReceiver<Void, CallException>() {
            @Override public void onResult(Void result) { }
            @Override public void onError(@NonNull CallException error) {
                Log.w(TAG, action + " failed: " + error.getCode());
            }
        };
    }

    // ---- Telecom to app ---------------------------------------------------

    @Override
    public void onSetActive(@NonNull Consumer<Boolean> done) {
        done.accept(true);
    }

    /** A real phone call was answered. This one is billed by the minute, so it ends instead of waiting on hold. */
    @Override
    public void onSetInactive(@NonNull Consumer<Boolean> done) {
        done.accept(true);
        finish(true);
    }

    @Override
    public void onAnswer(int videoState, @NonNull Consumer<Boolean> done) {
        done.accept(true);
    }

    @Override
    public void onDisconnect(@NonNull DisconnectCause cause, @NonNull Consumer<Boolean> done) {
        done.accept(true);
        control = null; // Telecom has already dropped it.
        finish(true);
    }

    @Override
    public void onCallStreamingStarted(@NonNull Consumer<Boolean> done) {
        done.accept(false);
    }

    @Override
    public void onCallEndpointChanged(@NonNull CallEndpoint endpoint) {
        route = endpoint;
        routesChanged();
    }

    @Override
    public void onAvailableCallEndpointsChanged(@NonNull List<CallEndpoint> endpoints) {
        options = endpoints;
        routesChanged();
    }

    private void routesChanged() {
        preferSpeaker();
        if (listener != null) listener.onRoutes(options, route);
    }

    /** Only a change made elsewhere, such as on the car's screen, is news to the page. */
    @Override
    public void onMuteStateChanged(boolean value) {
        if (value == muted) return;
        muted = value;
        if (listener != null) listener.onMuted(value);
    }

    @Override public void onCallStreamingFailed(int reason) { }
    @Override public void onEvent(@NonNull String event, @NonNull Bundle extras) { }
}
