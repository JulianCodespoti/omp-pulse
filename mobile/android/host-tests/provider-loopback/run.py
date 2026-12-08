#!/usr/bin/env python3
"""Exercise the real Android callback listener over loopback without an Android SDK."""
import pathlib
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[4]
HERE = pathlib.Path(__file__).resolve().parent
SOURCE = ROOT / 'mobile/android/app/src/main/java/com/omppulse/app/bridge/ProviderLoopback.java'

with tempfile.TemporaryDirectory(prefix='provider-loopback-') as temporary:
    subprocess.run(['java', 'com.sun.tools.javac.Main', '-Xlint:all', '-Werror', '-d', temporary,
                    str(SOURCE), str(HERE / 'ProviderLoopbackTest.java')], check=True, timeout=30)
    subprocess.run(['java', '-cp', temporary, 'com.omppulse.app.bridge.ProviderLoopbackTest'],
                   check=True, timeout=10)
