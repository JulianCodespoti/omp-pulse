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
 * Zero-RAM native Android dictation bridge backed by {@link SpeechRecognizer}.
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
    private boolean listening = false;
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
                listening = true;
                lastPartial = "";
                lastRmsAt = 0L;

                sr.setRecognitionListener(new RecognitionListener() {
                    @Override public void onReadyForSpeech(Bundle params) {
                        notifyListeners("speechReady", new JSObject(), false);
                    }
                    @Override public void onBeginningOfSpeech() {}
                    @Override public void onRmsChanged(float rmsdB) {
                        long now = SystemClock.elapsedRealtime();
                        if (now - lastRmsAt < 66) return;
                        lastRmsAt = now;
                        // SpeechRecognizer rmsdB typically spans -2..10 dB.
                        float norm = Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f));
                        float stepped = Math.round(norm * 20f) / 20f;
                        notifyListeners("speechRms", new JSObject().put("level", stepped), false);
                    }
                    @Override public void onBufferReceived(byte[] buffer) {}
                    @Override public void onEndOfSpeech() {
                        notifyListeners("speechEndOfSpeech", new JSObject(), false);
                    }
                    @Override public void onError(int error) {
                        boolean wasListening = listening;
                        listening = false;
                        String partial = lastPartial;
                        destroyRecognizerLocked();
                        if (!wasListening) return;
                        // If Android times out right after delivering a valid partial,
                        // emit it as final instead of dropping what the user said.
                        if ((error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
                                && partial != null && !partial.trim().isEmpty()) {
                            notifyListeners("speechFinal", new JSObject().put("text", partial.trim()), false);
                            return;
                        }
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
                        JSObject ev = new JSObject();
                        ev.put("code", code);
                        ev.put("message", message);
                        notifyListeners("speechError", ev, false);
                    }
                    @Override public void onResults(Bundle results) {
                        listening = false;
                        String text = bestResult(results);
                        if (text.isEmpty() && lastPartial != null) text = lastPartial.trim();
                        destroyRecognizerLocked();
                        notifyListeners("speechFinal", new JSObject().put("text", text), false);
                    }
                    @Override public void onPartialResults(Bundle partialResults) {
                        String text = bestResult(partialResults);
                        if (!text.isEmpty()) {
                            lastPartial = text;
                            notifyListeners("speechPartial", new JSObject().put("text", text), false);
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
                if (recognizer != null && listening) {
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
            listening = false;
            lastPartial = "";
            destroyRecognizerLocked();
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        listening = false;
        if (getActivity() != null) {
            getActivity().runOnUiThread(this::destroyRecognizerLocked);
        }
        super.handleOnDestroy();
    }

    private void destroyRecognizerLocked() {
        if (recognizer != null) {
            try { recognizer.cancel(); } catch (Throwable ignore) {}
            try { recognizer.destroy(); } catch (Throwable ignore) {}
            recognizer = null;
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
