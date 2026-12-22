package com.omppulse.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Log;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;
import java.util.Locale;

/**
 * Android dictation bridge backed by {@link SpeechRecognizer}.
 *
 * Emits live partial results as the user speaks (speechPartial), audio level
 * updates (speechRms), final transcripts (speechFinal), and structured errors
 * (speechError). Prefers on-device recognition on Android 12+ when available,
 * falling back to the system recognition service without blocking on a 280 MB
 * local ASR model.
 */
@CapacitorPlugin(
    name = "OmpSpeech",
    permissions = {
        @Permission(alias = "audio", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class NativeSpeechPlugin extends Plugin {
    private static final String TAG = "OmpSpeech";
    private SpeechRecognizer recognizer;
    // All composers share one Capacitor plugin. A cancelled recogniser can
    // still deliver callbacks after a different chat has started listening.
    private String activeTake;
    private volatile String pendingTake;
    private long lastRmsAt = 0L;
    private String lastPartial = "";

    private static boolean onDeviceAvailable(Context ctx) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && SpeechRecognizer.isOnDeviceRecognitionAvailable(ctx);
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        Context ctx = getContext();
        boolean onDevice = onDeviceAvailable(ctx);
        boolean available = onDevice || SpeechRecognizer.isRecognitionAvailable(ctx);
        JSObject ret = new JSObject();
        ret.put("available", available);
        ret.put("onDevice", onDevice);
        call.resolve(ret);
    }

    @PluginMethod
    public void start(PluginCall call) {
        Context ctx = getContext();
        if (!onDeviceAvailable(ctx) && !SpeechRecognizer.isRecognitionAvailable(ctx)) {
            call.reject("Speech recognition is not available on this device.", "unavailable");
            return;
        }
        String takeId = call.getString("takeId");
        if (takeId == null || takeId.isEmpty()) {
            call.reject("Missing recording identity.", "error");
            return;
        }
        pendingTake = takeId;
        boolean granted = ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
        if (!granted) {
            requestPermissionForAlias("audio", call, "audioPermCallback");
            return;
        }
        beginListening(call);
    }

    @PermissionCallback
    private void audioPermCallback(PluginCall call) {
        boolean granted = ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
        if (!granted) {
            call.reject("Microphone access is blocked.", "denied");
            return;
        }
        beginListening(call);
    }

    private void beginListening(PluginCall call) {
        String lang = call.getString("language", Locale.getDefault().toLanguageTag());
        if (getActivity() == null) {
            call.reject("No active window.", "unavailable");
            return;
        }
        getActivity().runOnUiThread(() -> {
            String takeId = call.getString("takeId");
            if (takeId == null || !takeId.equals(pendingTake)) {
                call.reject("Recording cancelled.", "cancelled");
                return;
            }
            pendingTake = null;
            try {
                destroyRecognizerLocked();
                Context ctx = getContext();
                SpeechRecognizer sr;
                if (onDeviceAvailable(ctx)) {
                    sr = SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx);
                } else {
                    sr = SpeechRecognizer.createSpeechRecognizer(ctx);
                }
                recognizer = sr;
                activeTake = takeId;
                lastPartial = "";
                lastRmsAt = 0L;

                sr.setRecognitionListener(new RecognitionListener() {
                    private JSObject event() { return new JSObject().put("takeId", takeId); }
                    @Override public void onReadyForSpeech(Bundle params) {
                        if (sr != recognizer) return;
                        notifyListeners("speechReady", event(), false);
                    }
                    @Override public void onBeginningOfSpeech() {}
                    @Override public void onRmsChanged(float rmsdB) {
                        if (sr != recognizer) return;
                        long now = SystemClock.elapsedRealtime();
                        if (now - lastRmsAt < 66) return;
                        lastRmsAt = now;
                        // SpeechRecognizer rmsdB typically spans -2..10 dB.
                        float norm = Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f));
                        float stepped = Math.round(norm * 20f) / 20f;
                        notifyListeners("speechRms", event().put("level", stepped), false);
                    }
                    @Override public void onBufferReceived(byte[] buffer) {}
                    @Override public void onEndOfSpeech() {
                        if (sr != recognizer) return;
                        notifyListeners("speechEndOfSpeech", event(), false);
                    }
                    @Override public void onError(int error) {
                        if (sr != recognizer) return;
                        // A timeout is not a final result. The web client can
                        // recover any words as a draft, never as a voice send.
                        String partial = lastPartial;
                        destroyRecognizerLocked();
                        String code;
                        String message;
                        switch (error) {
                            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                                code = "denied";
                                message = "Microphone access is blocked.";
                                break;
                            case SpeechRecognizer.ERROR_NO_MATCH:
                            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                                code = "no_match";
                                message = "Did not catch that. Try again.";
                                break;
                            case SpeechRecognizer.ERROR_AUDIO:
                                code = "audio";
                                message = "Could not access the microphone. Try again.";
                                break;
                            case SpeechRecognizer.ERROR_NETWORK:
                            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                                code = "network";
                                message = "Speech service unreachable. Try again.";
                                break;
                            default:
                                code = "error";
                                message = "Speech recognition failed (" + error + ").";
                                break;
                        }
                        JSObject ev = event().put("partial", partial);
                        ev.put("code", code);
                        ev.put("message", message);
                        notifyListeners("speechError", ev, false);
                    }
                    @Override public void onResults(Bundle results) {
                        if (sr != recognizer) return;
                        String text = bestResult(results);
                        boolean complete = !text.isEmpty();
                        if (text.isEmpty() && lastPartial != null) text = lastPartial.trim();
                        destroyRecognizerLocked();
                        notifyListeners("speechFinal", event().put("text", text).put("complete", complete), false);
                    }
                    @Override public void onPartialResults(Bundle partialResults) {
                        if (sr != recognizer) return;
                        String text = bestResult(partialResults);
                        if (!text.isEmpty()) {
                            lastPartial = text;
                            notifyListeners("speechPartial", event().put("text", text), false);
                        }
                    }
                    @Override public void onEvent(int eventType, Bundle params) {}
                });

                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                if (lang != null && !lang.isEmpty()) {
                    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
                }
                sr.startListening(intent);
                call.resolve(new JSObject().put("started", true));
            } catch (Throwable e) {
                Log.w(TAG, "start speech recognition failed", e);
                destroyRecognizerLocked();
                call.reject("Could not start speech recognition.", "error");
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (getActivity() == null) {
            call.resolve();
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                if (activeTake != null && activeTake.equals(call.getString("takeId"))) {
                    recognizer.stopListening();
                }
            } catch (Throwable e) {
                Log.d(TAG, "stopListening failed", e);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        if (getActivity() == null) {
            call.resolve();
            return;
        }
        getActivity().runOnUiThread(() -> {
            String takeId = call.getString("takeId");
            if (takeId != null && takeId.equals(pendingTake)) pendingTake = null;
            if (takeId != null && takeId.equals(activeTake)) destroyRecognizerLocked();
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        pendingTake = null;
        if (getActivity() != null) {
            getActivity().runOnUiThread(this::destroyRecognizerLocked);
        }
        super.handleOnDestroy();
    }

    private void destroyRecognizerLocked() {
        SpeechRecognizer previous = recognizer;
        recognizer = null;
        activeTake = null;
        lastPartial = "";
        if (previous != null) {
            try { previous.cancel(); } catch (Throwable ignore) {}
            try { previous.destroy(); } catch (Throwable ignore) {}
        }
    }

    private static String bestResult(Bundle bundle) {
        if (bundle == null) return "";
        ArrayList<String> matches = bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (matches == null || matches.isEmpty()) return "";
        String first = matches.get(0);
        return first == null ? "" : first.trim();
    }
}
