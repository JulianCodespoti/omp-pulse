#!/bin/sh
# omp-pulse installer for Linux and macOS.
#
# Downloads the release binary for this OS/arch, verifies its SHA256 against
# the release's SHA256SUMS file, and installs it to ~/.local/bin.
#
# Usage:
#   sh -c 'installer=$(curl -fsSL --retry 2 https://raw.githubusercontent.com/JulianCodespoti/omp-pulse/main/install.sh) && sh -c "$installer"' &&
#   export PATH="$HOME/.local/bin:$PATH"
#   OMP_PULSE_VERSION=0.1.0 sh install.sh          # pin a version
#   OMP_PULSE_INSTALL_DIR="$HOME/bin" sh install.sh # override the install dir
#   OMP_PULSE_BASE_URL=http://localhost:8000 sh install.sh  # mirror or local test
#
# POSIX sh only; no bashisms. Windows users: install.ps1.
set -eu

# --- detect OS and architecture ----------------------------------------------
os="$(uname -s)"
arch="$(uname -m)"

case "$os" in
Linux) os="linux" ;;
Darwin) os="macos" ;;
*)
  echo "unsupported OS: $os (only Linux and macOS have a binary release)" >&2
  exit 1
  ;;
esac

case "$arch" in
x86_64 | amd64) target_arch="x86_64" ;;
aarch64 | arm64) target_arch="aarch64" ;;
*)
  echo "unsupported architecture: $arch" >&2
  exit 1
  ;;
esac

if [ "$os" = "linux" ]; then
  # Linux releases are static musl builds: one binary per architecture runs on
  # every distribution, glibc or musl, old or new.
  target="$target_arch-unknown-linux-musl"
else
  target="$target_arch-apple-darwin"
fi

# --- locate fetch and hash tools ---------------------------------------------
fetch=""
if command -v curl >/dev/null 2>&1; then
  fetch="curl -fsSL"
elif command -v wget >/dev/null 2>&1; then
  fetch="wget -qO-"
else
  echo "need curl or wget to download the release" >&2
  exit 1
fi

sha_tool=""
if command -v sha256sum >/dev/null 2>&1; then
  sha_tool="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  sha_tool="shasum -a 256"
else
  echo "need sha256sum or shasum to verify the download" >&2
  exit 1
fi

# Shared networks can exhaust GitHub's anonymous API quota (403) while the
# downloads still work. The release manifest already lists the version.
releases="https://github.com/JulianCodespoti/omp-pulse/releases"
version="${OMP_PULSE_VERSION:-}"
if [ -n "$version" ]; then
  base="$releases/download/v$version"
else
  base="$releases/latest/download"
fi
base="${OMP_PULSE_BASE_URL:-$base}"
dest="${OMP_PULSE_INSTALL_DIR:-$HOME/.local/bin}"

sums="$($fetch "$base/SHA256SUMS")" || {
  echo "could not download $base/SHA256SUMS" >&2
  exit 1
}
# Accept exactly one checksum for this target. Only a version, never an
# arbitrary filename from the manifest, can become part of a download URL.
entry="$(printf '%s\n' "$sums" | awk -v target="$target" -v pin="$version" '
  { sub(/\r$/, "") }
  NF == 2 && length($1) == 64 && $1 ~ /^[0-9a-fA-F]+$/ {
    v = $2
    if (!sub(/^\*?omp-pulse-/, "", v) || !sub("-" target "[.]tar[.]gz$", "", v)) next
    if (v !~ /^[0-9]+[.][0-9]+[.][0-9]+([-+][0-9A-Za-z.+-]+)?$/ || (pin != "" && v != pin)) next
    entry = tolower($1) " " v
    count++
  }
  END { if (count == 1) print entry }
')"
if [ -z "$entry" ]; then
  echo "expected one prebuilt binary for $target in $base/SHA256SUMS" >&2
  echo "build from source instead:" >&2
  echo "  https://github.com/JulianCodespoti/omp-pulse#build-from-source" >&2
  exit 1
fi

expected="${entry%% *}"
version="${entry#* }"
asset="omp-pulse-$version-$target.tar.gz"
# A new release can become latest between requests. Fetch the exact one.
base="${OMP_PULSE_BASE_URL:-$releases/download/v$version}"

# --- download, verify, install ------------------------------------------------
tmp="$(mktemp -d "${TMPDIR:-/tmp}/omp-pulse-install-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT INT TERM

echo "downloading $asset"
$fetch "$base/$asset" >"$tmp/omp-pulse.tar.gz"

echo "verifying SHA256"
actual="$($sha_tool "$tmp/omp-pulse.tar.gz" | awk '{ print $1 }')"
if [ "$actual" != "$expected" ]; then
  echo "SHA256 mismatch: expected $expected, got $actual" >&2
  exit 1
fi

mkdir -p "$dest"
tar -xzf "$tmp/omp-pulse.tar.gz" -C "$tmp"
install -m 0755 "$tmp/omp-pulse" "$dest/omp-pulse"

echo "installed $dest/omp-pulse"
if ! printf '%s\n' "$PATH" | tr ':' '\n' | grep -Fxq -- "$dest"; then
  echo
  printf 'note: %s is not on your PATH. Run this first:\n' "$dest"
  # A piped installer cannot change its parent shell. Quote the actual path,
  # including any shell metacharacters in a custom install directory.
  quoted=$(printf '%s' "$dest" | sed 's/[\\"$`]/\\&/g')
  printf "  export PATH=\"%s:\$PATH\"\n" "$quoted"
  echo "For future terminals, add the same line to your shell's startup file."
fi
echo
echo "next step: run  omp-pulse setup"
