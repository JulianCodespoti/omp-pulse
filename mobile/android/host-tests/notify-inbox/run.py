#!/usr/bin/env python3
"""Shared notification inbox, native client side: platform-free logic run unchanged on a host JDK.

Compiles NotifyScope, NotifyInboxStore, NotifyStreamSession, NotifyAcks and NotifyAckClient from
mobile/android/app/src/main/java as they are, against a small org.json stand-in. The one network
test is a loopback HTTP server on 127.0.0.1. No Android SDK, Gradle, device or daemon.
"""
import pathlib
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[4]
HERE = pathlib.Path(__file__).resolve().parent
NATIVE = ROOT / "mobile/android/app/src/main/java/com/omppulse/app"
PRODUCTION = ["NotifyScope", "NotifyInboxStore", "NotifyStreamSession", "NotifyAcks", "NotifyAckClient"]


def main():
    with tempfile.TemporaryDirectory(prefix="notify-inbox-") as directory:
        sources = [str(NATIVE / (name + ".java")) for name in PRODUCTION]
        sources += [str(path) for path in sorted((HERE / "org/json").glob("*.java"))]
        sources.append(str(HERE / "NotifyInboxTest.java"))
        subprocess.run(["java", "com.sun.tools.javac.Main", "-Xlint:all", "-Werror", "-d", directory] + sources,
                       check=True, timeout=120)
        subprocess.run(["java", "-cp", directory, "com.omppulse.app.NotifyInboxTest"], check=True, timeout=180)


if __name__ == "__main__":
    main()
