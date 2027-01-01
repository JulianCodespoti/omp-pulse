#!/usr/bin/env python3
"""Check the shell's document lifetimes and screenshot geometry on a host JVM."""
import pathlib
import subprocess
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
SOURCE = HERE.parents[1] / 'app/src/main/java/com/omppulse/app'

with tempfile.TemporaryDirectory(prefix='preview-frame-') as output:
    subprocess.run(['java', 'com.sun.tools.javac.Main', '-Xlint:all', '-Werror', '-d', output,
                    str(SOURCE / 'AppDocument.java'), str(SOURCE / 'NotifyScope.java'),
                    str(SOURCE / 'DocumentGate.java'), str(SOURCE / 'CaptureBounds.java'),
                    str(SOURCE / 'PendingCapture.java'),
                    str(HERE / 'PreviewFrameTest.java')], check=True, timeout=30)
    subprocess.run(['java', '-ea', '-cp', output, 'com.omppulse.app.PreviewFrameTest'],
                   check=True, timeout=10)
