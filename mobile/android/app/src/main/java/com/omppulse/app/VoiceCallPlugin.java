package com.omppulse.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.telecom.CallEndpoint;

import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.List;

/**
 * Lets the page's voice call be a call to Android ({@link TelecomCall}).
 * Before Android 14, {@code start} answers {@code carried: false} and the call
 * lives only as long as the page is on screen.
 */
@CapacitorPlugin(
    name = "OmpCall",
    permissions = { @Permission(alias = "audio", strings = { Manifest.permission.RECORD_AUDIO }) }
)
public class VoiceCallPlugin extends Plugin {
    private static boolean callRequested;

    /** The page's current call and its unanswered start. Main thread only. */
    private TelecomCall call;
    private PluginCall starting;

    /** {@link CallActivity}: the next page to come forward should place a call. */
    static void requestCall() {
        callRequested = true;
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (!callRequested || !(getActivity() instanceof MainActivity)) return;
        callRequested = false;
        // Kept until the page listens: on a cold start it has not loaded yet.
        notifyListeners("callRequested", new JSObject(), true);
    }

    @PluginMethod
    public void start(PluginCall request) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            request.resolve(new JSObject().put("carried", false));
        } else if (microphoneAllowed()) {
            begin(request);
        } else {
            // Android refuses a microphone service before the permission.
            requestPermissionForAlias("audio", request, "microphoneAnswered");
        }
    }

    @PermissionCallback
    private void microphoneAnswered(PluginCall request) {
        if (!microphoneAllowed()) {
            request.reject("Allow Microphone in Android app permissions to make a call.", "denied");
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            begin(request);
        }
    }

    private boolean microphoneAllowed() {
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private void begin(PluginCall request) {
        onMain(() -> {
            endCall();
            starting = request;
            // Events name their call, so one that crosses with a new start is ignored.
            int id = request.getInt("id", 0);
            call = new TelecomCall(getContext(), new TelecomCall.Listener() {
                @Override
                public void onStarted() {
                    starting = null;
                    request.resolve(new JSObject().put("carried", true));
                }

                @Override
                public void onRefused(String message) {
                    call = null;
                    starting = null;
                    request.reject(message, "refused");
                }

                @Override
                public void onEnded() {
                    call = null;
                    settleStart();
                    notifyListeners("callEnded", event(), false);
                }

                @Override
                public void onMuted(boolean muted) {
                    notifyListeners("callMuted", event().put("muted", muted), false);
                }

                @Override
                public void onRoutes(List<CallEndpoint> options, CallEndpoint current) {
                    JSArray list = new JSArray();
                    for (CallEndpoint option : options) {
                        list.put(new JSObject()
                                .put("id", option.getIdentifier().toString())
                                .put("name", option.getEndpointName().toString())
                                .put("kind", kind(option.getEndpointType())));
                    }
                    notifyListeners("callRoutes", event().put("options", list)
                            .put("current", current == null ? "" : current.getIdentifier().toString()), false);
                }

                private JSObject event() {
                    return new JSObject().put("id", id);
                }
            });
            call.start();
        });
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private static String kind(int type) {
        switch (type) {
            case CallEndpoint.TYPE_BLUETOOTH: return "bluetooth";
            case CallEndpoint.TYPE_WIRED_HEADSET: return "headset";
            case CallEndpoint.TYPE_SPEAKER: return "speaker";
            default: return "phone";
        }
    }

    @PluginMethod
    public void connected(PluginCall request) {
        withCall(request, () -> call.connected());
    }

    @PluginMethod
    public void setMuted(PluginCall request) {
        boolean muted = Boolean.TRUE.equals(request.getBoolean("muted", false));
        withCall(request, () -> call.setMuted(muted));
    }

    @PluginMethod
    public void setRoute(PluginCall request) {
        withCall(request, () -> call.setRoute(request.getString("id", "")));
    }

    @PluginMethod
    public void end(PluginCall request) {
        withCall(request, this::endCall);
    }

    private void withCall(PluginCall request, Runnable action) {
        onMain(() -> {
            if (call != null) action.run();
            request.resolve();
        });
    }

    private void endCall() {
        if (call == null) return;
        call.end();
        call = null;
        settleStart();
    }

    private void settleStart() {
        if (starting != null) starting.reject("The call was ended.", "ended");
        starting = null;
    }

    /** The renderer died, and the audio with it. */
    void pageGone() {
        endCall();
    }

    private void onMain(Runnable action) {
        ContextCompat.getMainExecutor(getContext()).execute(action);
    }

    @Override
    protected void handleOnDestroy() {
        endCall();
        super.handleOnDestroy();
    }
}
