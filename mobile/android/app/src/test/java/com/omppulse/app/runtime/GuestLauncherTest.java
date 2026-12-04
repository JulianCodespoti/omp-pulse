package com.omppulse.app.runtime;

import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.util.List;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class GuestLauncherTest {
    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void guestDaemonReadsTheExistingConversationImportFolder() throws IOException {
        RuntimePaths paths = new RuntimePaths(
                tmp.newFolder("phone"), tmp.newFolder("lib"), tmp.newFolder("storage"), new NioPosix());
        List<String> cmd = new GuestLauncher(paths).command("omp-pulse", "serve").command();

        int env = cmd.indexOf("/usr/bin/env");
        int pin = cmd.indexOf("OMP_PULSE_SESSIONS_ROOT=/root/.local/share/omp/sessions");
        assertTrue("the guest env must pin the import folder before startup: " + cmd,
                env >= 0 && pin > env && pin < cmd.indexOf("omp-pulse"));
    }
}
