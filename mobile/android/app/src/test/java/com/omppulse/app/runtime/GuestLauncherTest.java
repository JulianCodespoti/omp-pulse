package com.omppulse.app.runtime;

import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class GuestLauncherTest {
    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    /**
     * The guest daemon's default sessions root follows omp's own layout (~/.omp/agent/sessions), but
     * every phone conversation, and the conversation import's write and verify target, lives in
     * /root/.local/share/omp. Dropping the pin would make the daemon hide existing chats, so it must
     * reach the guest as an env argument, ahead of the command being run.
     */
    @Test
    public void everyGuestCommandPinsTheSessionsRootWhereExistingChatsLive() throws IOException {
        File base = tmp.newFolder("phone");
        RuntimePaths paths = new RuntimePaths(base, tmp.newFolder("lib"), tmp.newFolder("storage"), new NioPosix());
        List<String> cmd = new GuestLauncher(paths).command("omp-pulse", "serve").command();

        int env = cmd.indexOf("/usr/bin/env");
        int pin = cmd.indexOf("OMP_PULSE_SESSIONS_ROOT=/root/.local/share/omp/sessions");
        assertTrue("pin missing from " + cmd, env >= 0 && pin > env);
        assertTrue("pin must precede the program in " + cmd, pin < cmd.indexOf("omp-pulse"));
    }
}
