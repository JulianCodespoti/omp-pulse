package com.omppulse.app;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;

/**
 * Where the widget's and the app icon's "Call omp" land. It is not exported:
 * MainActivity accepts links from any app or web page, and none of those may
 * switch the microphone on and start a call that is billed by the minute.
 */
public final class CallActivity extends Activity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        VoiceCallPlugin.requestCall();
        startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        finish();
    }
}
