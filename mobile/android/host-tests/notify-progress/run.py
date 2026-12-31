#!/usr/bin/env python3
"""The running-turn notification: shown while a turn runs, gone when it ends.

Feeds the daemon's own payloads (payloads.json, which a Rust test in
src/server/push/progress.rs holds the daemon to) to NotifyService and
NotificationHelper methods extracted verbatim. The Android shade and builder
are fakes and org.json is shared with the notify-inbox harness.
"""
import pathlib
import subprocess
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[3]
HELPER = ROOT / "mobile/android/app/src/main/java/com/omppulse/app/NotificationHelper.java"
SERVICE = HELPER.with_name("NotifyService.java")
JSON = HERE.parent / "notify-inbox/org/json"


def span(source: str, start: str, end: str) -> str:
    first = source.index(start)
    return source[first:source.index(end, first)]


def main() -> None:
    source = HELPER.read_text()
    methods = span(source, "    private static int lastSummaryCount;", "    /**\n     * Cancel delivered notifications")
    methods += span(source, "    static void cancelInboxNotifications(", "    /**\n     * Whether one delivered")
    service = SERVICE.read_text()
    listener = span(service, "    private final Set<String> runningTurns", "    // Newest onStartCommand")
    listener += span(service, "    // ---- foreground ----", "    /**\n     * Declines a start request.")
    listener += span(service, "    // ---- live turn status ----", "    /**\n     * Another screen points")
    with tempfile.TemporaryDirectory(prefix="notify-progress-") as directory:
        fixture = pathlib.Path(directory) / "ProgressFixture.java"
        template = (HERE / "ProgressFixture.java.template").read_text()
        fixture.write_text(template.replace("// EXACT_SOURCE_METHODS", methods).replace("// EXACT_SERVICE", listener))
        subprocess.run(["java", "com.sun.tools.javac.Main", "-Xlint:all", "-Werror", "-d", directory, str(fixture),
                        *[str(path) for path in sorted(JSON.glob("*.java"))]], check=True, timeout=60)
        subprocess.run(["java", "-cp", directory, "com.omppulse.app.ProgressFixture", str(HERE / "payloads.json")],
                       check=True, timeout=30)


if __name__ == "__main__":
    main()
