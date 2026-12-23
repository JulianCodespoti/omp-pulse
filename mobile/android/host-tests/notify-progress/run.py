#!/usr/bin/env python3
"""The running-turn notification: shown while a turn runs, gone when it ends.

Feeds the daemon's own payloads (payloads.json, which a Rust test in
src/server/push/progress.rs holds the daemon to) to NotificationHelper's progress
code, extracted verbatim. The Android shade and builder are fakes and org.json is
the stand-in shared with the notify-inbox harness. No SDK, Gradle, device or daemon.
"""
import pathlib
import subprocess
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[3]
HELPER = ROOT / "mobile/android/app/src/main/java/com/omppulse/app/NotificationHelper.java"
JSON = HERE.parent / "notify-inbox/org/json"


def main():
    source = HELPER.read_text()
    start = source.index("    private static final long PROGRESS_TIMEOUT_MS")
    methods = source[start:source.index("    /**\n     * Drop every progress notification.", start)]
    with tempfile.TemporaryDirectory(prefix="notify-progress-") as directory:
        fixture = pathlib.Path(directory) / "ProgressFixture.java"
        template = (HERE / "ProgressFixture.java.template").read_text()
        fixture.write_text(template.replace("// EXACT_SOURCE_METHODS", methods))
        subprocess.run(["java", "com.sun.tools.javac.Main", "-Xlint:all", "-Werror", "-d", directory, str(fixture),
                        *[str(path) for path in sorted(JSON.glob("*.java"))]], check=True, timeout=60)
        subprocess.run(["java", "-cp", directory, "com.omppulse.app.ProgressFixture", str(HERE / "payloads.json")],
                       check=True, timeout=30)


if __name__ == "__main__":
    main()
