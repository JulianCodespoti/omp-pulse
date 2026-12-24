#!/usr/bin/env python3
"""The chats of the other computers: real loopback HTTP for the transport, a scripted one for what is kept.

Needs only python3 and a JDK. OtherChats.java has no Android dependency, so the production
source is compiled unchanged; the test serves HTTP on 127.0.0.1 only.
"""
import pathlib
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[4]
HERE = pathlib.Path(__file__).resolve().parent
SOURCE = ROOT / 'mobile/android/app/src/main/java/com/omppulse/app/bridge/OtherChats.java'


def main():
    with tempfile.TemporaryDirectory(prefix='other-chats-') as temporary:
        subprocess.run(['java', 'com.sun.tools.javac.Main', '-Xlint:all', '-Werror', '-d', temporary,
                        str(SOURCE), str(HERE / 'OtherChatsTest.java')], check=True, timeout=90)
        subprocess.run(['java', '-cp', temporary, 'com.omppulse.app.bridge.OtherChatsTest'],
                       check=True, timeout=120)


if __name__ == '__main__':
    main()
