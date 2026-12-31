#!/usr/bin/env python3
"""Follow completed Pulse web deployments on a Windows computer reached over WSL SSH."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from typing import NamedTuple


class Release(NamedTuple):
    daemon: str
    client: str
    protocol: int
    minimum: int


def identity(value: str) -> str:
    if not re.fullmatch("[0-9a-f]{20}", value):
        raise ValueError("expected a published Pulse build")
    return value


def live(state: Path, curl: str) -> Release:
    # Windows loopback belongs to Windows, not necessarily to its WSL guest.
    # The owner header stays on that computer, off argv and out of the archive.
    port = int(json.loads((state / "daemon.json").read_bytes())["port"])
    header = b"Authorization: Bearer " + (state / "token").read_bytes().strip() + b"\n"
    version = subprocess.run(
        [
            curl,
            "-fsS",
            "--max-time",
            "5",
            "--noproxy",
            "*",
            "-H",
            "@-",
            f"http://127.0.0.1:{port}/api/version",
        ],
        input=header,
        stdout=subprocess.PIPE,
        check=True,
    )
    data = json.loads(version.stdout)
    if not data["ok"]:
        raise RuntimeError("Pulse is not ready")
    return Release(
        identity(data["daemonId"]),
        identity(data["releaseId"]),
        int(data["protocolVersion"]),
        int(data["minClientProtocolVersion"]),
    )


def send(host: str, destination: str) -> None:
    state = Path(
        os.environ.get("OMP_PULSE_STATE_DIR", Path.home() / ".local/state/omp-pulse")
    )
    clients = state / "client"
    ledger = clients / ".deployed"
    while True:
        last = ledger.read_text().splitlines()[-1]
        current = live(state, "curl")
        if last != f"{current.daemon} {current.client}":
            raise RuntimeError("local deploy not live yet")
        folder = clients / current.client
        if (
            folder.is_symlink()
            or (folder / "release-id").read_text().strip() != current.client
        ):
            raise RuntimeError("missing published web client")
        # Ship only the immutable Vite output. Neither a working copy nor a
        # matching version of this script needs to be installed on the peer.
        with tempfile.TemporaryFile() as archive:
            with tarfile.open(fileobj=archive, mode="w:gz", compresslevel=1) as bundle:
                bundle.add(folder, arcname=".")
            archive.seek(0)
            digest = hashlib.file_digest(archive, "sha256").hexdigest()
            archive.seek(0)
            command = shlex.join(
                [
                    "python3",
                    "-c",
                    Path(__file__).read_text(),
                    "--receive",
                    destination,
                    current.client,
                    str(current.protocol),
                    digest,
                ]
            )
            result = subprocess.run(
                [
                    "ssh",
                    "-T",
                    "-oBatchMode=yes",
                    "-oStrictHostKeyChecking=yes",
                    "-oConnectTimeout=10",
                    "--",
                    host,
                    command,
                ],
                stdin=archive,
                timeout=90,
            )
            if result.returncode:
                raise RuntimeError(
                    f"{host}: publish of {current.client} failed ({result.returncode})"
                )
        # A second deploy can finish during the transfer while the path unit is busy.
        if ledger.read_text().splitlines()[-1] == last:
            return


def point(pointer: Path, client: str) -> None:
    with tempfile.NamedTemporaryFile(
        dir=pointer.parent, prefix=".point-", delete=False
    ) as f:
        f.write(f"{client}\n".encode())
    os.replace(f.name, pointer)


def activate(state: Path, previous: Release, client: str) -> None:
    pointer = state / "client" / f"for-{previous.daemon}"
    if (
        pointer.read_text().strip() != previous.client
        or live(state, "curl.exe") != previous
    ):
        raise RuntimeError("desktop deployment changed during transfer")
    point(pointer, client)
    confirmed = False
    try:
        deadline = time.monotonic() + 8
        while True:
            now = live(state, "curl.exe")
            if now.daemon != previous.daemon:
                raise RuntimeError("desktop daemon changed during activation")
            if now.client == client:
                confirmed = True
                return
            if time.monotonic() >= deadline:
                raise RuntimeError("desktop did not serve the new client")
            time.sleep(0.15)
    finally:
        if not confirmed and pointer.read_text().strip() == client:
            point(pointer, previous.client)


def stage(target: Path, digest: str) -> bool:
    """Stage the whole client or leave the previous directory intact. Return true for a new copy."""
    with (
        tempfile.TemporaryFile() as archive,
        tempfile.TemporaryDirectory(dir=target.parent, prefix=".mirror-") as tmp,
    ):
        shutil.copyfileobj(sys.stdin.buffer, archive)
        archive.seek(0)
        if hashlib.file_digest(archive, "sha256").hexdigest() != digest:
            raise RuntimeError("incomplete web client transfer")
        fresh = not target.exists()
        files = Path(tmp) / "files" if fresh else target
        if fresh:
            archive.seek(0)
            with tarfile.open(fileobj=archive, mode="r:gz") as bundle:
                if any(not (item.isfile() or item.isdir()) for item in bundle):
                    raise ValueError(
                        "only regular files and directories belong in a web client"
                    )
                bundle.extractall(files, filter="data")
        if (
            files.is_symlink()
            or (files / "release-id").read_text().strip() != target.name
            or not (files / "index.html").is_file()
        ):
            raise ValueError("not a complete web client")
        if fresh:
            files.rename(target)
        return fresh


def remember(clients: Path, release: str, previous: str) -> None:
    # Never prune a native deployment. Remember only directories we created,
    # and retain old hashed chunks for tabs that are still open.
    ledger = clients / ".mirrored"
    owned = ledger.read_text().splitlines() if ledger.exists() else []
    owned.append(release)
    keep = {p.read_text().strip() for p in clients.glob("for-*")}
    keep.update([previous, *owned[-5:]])
    for old in set(owned) - keep:
        folder = clients / identity(old)
        if folder.is_dir():
            shutil.rmtree(folder)
    ledger.write_text("".join(f"{item}\n" for item in owned if item in keep))


def receive(state: Path, client: str, protocol: int, digest: str) -> None:
    clients = state / "client"
    with (clients / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        previous = live(state, "curl.exe")
        if not previous.minimum <= protocol <= previous.protocol:
            raise RuntimeError(
                f"desktop needs a compatible daemon for protocol {protocol}"
            )
        if previous.client == client:
            print(f"desktop     {client}  already live")
            return
        fresh = stage(clients / client, digest)
        if fresh:
            remember(clients, client, previous.client)
        activate(state, previous, client)
        print(
            f"desktop     {client}  live (was {previous.client}, daemon {previous.daemon} unchanged)"
        )


if __name__ == "__main__":
    try:
        if len(sys.argv) == 6 and sys.argv[1] == "--receive":
            receive(
                Path(sys.argv[2]), identity(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
            )
        elif len(sys.argv) == 3:
            send(*sys.argv[1:])
        else:
            sys.exit("usage: pulse-mirror.py SSH_HOST WINDOWS_STATE_DIR_IN_WSL")
    except subprocess.TimeoutExpired:
        sys.exit("pulse-mirror: desktop transfer timed out")
    except (
        OSError,
        ValueError,
        KeyError,
        RuntimeError,
        tarfile.TarError,
        subprocess.CalledProcessError,
    ) as error:
        sys.exit(f"pulse-mirror: {error}")
