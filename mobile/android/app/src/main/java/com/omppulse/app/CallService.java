package com.omppulse.app;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import androidx.annotation.RequiresApi;
import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;

/**
 * Runs for as long as {@link TelecomCall} does. Its microphone type is what
 * lets the page keep listening with the screen locked or another app in front.
 */
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
public final class CallService extends Service {
    private static final String TAG = "OmpCall";
    private static final String HANG_UP = "com.omppulse.app.HANG_UP";
    private static final int NOTIFICATION_ID = 7341;
    private PowerManager.WakeLock wakeLock;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && HANG_UP.equals(intent.getAction())) {
            TelecomCall.hangUp();
            return START_NOT_STICKY;
        }
        try {
            // Always, even when the call is already over: Android kills an app
            // that starts a foreground service and never shows it.
            startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
                    | ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } catch (RuntimeException error) {
            Log.w(TAG, "call service refused", error);
            TelecomCall.hangUp();
        }
        if (!TelecomCall.active()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (wakeLock == null) {
            wakeLock = getSystemService(PowerManager.class)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "omp-pulse:call");
            wakeLock.acquire();
        }
        return START_NOT_STICKY;
    }

    private Notification notification() {
        NotificationHelper.ensureChannels(this);
        PendingIntent hangUp = PendingIntent.getService(this, 0,
                new Intent(this, CallService.class).setAction(HANG_UP), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setClass(this, MainActivity.class),
                PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, NotificationHelper.CH_CALL)
                .setSmallIcon(R.drawable.ic_stat_omp)
                .setContentIntent(open)
                .setOngoing(true)
                .setUsesChronometer(true)
                .setStyle(NotificationCompat.CallStyle.forOngoingCall(
                        new Person.Builder().setName(TelecomCall.NAME).setImportant(true).build(), hangUp))
                .build();
    }

    /** Swiping the app away destroys the page that carries the audio. */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        TelecomCall.hangUp();
    }

    @Override
    public void onDestroy() {
        if (wakeLock != null) wakeLock.release();
        super.onDestroy();
    }
}
