#!/usr/bin/env bash
# Temporary runner files, never uploaded. Verify both the upstream binary and model.
set -euo pipefail
guide=$PWD/${GUIDE_FOR_DOWNLOAD:-README.md}
cd "$RUNNER_TEMP"
mkdir model
cd model
case $RUNNER_OS:$RUNNER_ARCH in
  macOS:X64) suffix=macos-x64.tar.gz; sum=bae9cd399cb4d676a85c736edbc7c0ef4e186a5be615efd0b8d17bdaaff04b86 ;;
  Linux:ARM64) suffix=ubuntu-arm64.tar.gz; sum=1c5379eb3ff660da4472248c08b17ea96bba4b433c4350ce69fe2aa017d7891b ;;
  macOS:ARM64) suffix=macos-arm64.tar.gz; sum=51e7cdb802fd2cf885bee0ef85ae0af97c4d39527b25d0cc19825ac86fbfd852 ;;
  Linux:X64) suffix=ubuntu-x64.tar.gz; sum=0aeb71e7a2227da4e52ce64b9af50a5eb7d232730f846cd3d586392cbd50e0ff ;;
  Windows:X64) suffix=win-cpu-x64.zip; sum=ca89c205048e38ec40f2408b8b9d1b5092db20c12e1ad4c71596c2c6f96a5c78 ;;
  *) exit 1 ;;
esac
check() {
  if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi
}
if grep -qF 'https://github.com/ggml-org/llama.cpp/releases/tag/b13718' "$guide"; then
  archive="https://github.com/ggml-org/llama.cpp/releases/download/b13718/llama-b13718-bin-$suffix"
else
  archive=$(grep -oE 'https://github.com/ggml-org/llama.cpp/releases/download/b[0-9]+/llama-b[0-9]+-bin-[^)]+' "$guide" | grep -F -- "-bin-$suffix")
fi
echo "CPU server from guide: ${archive##*/}"
curl -fsSL --retry 2 "$archive" -o server
printf '%s  server\n' "$sum" | check
if [[ $suffix == *.zip ]]; then
  mv server server.zip
  powershell.exe -NoProfile -NonInteractive -Command 'Expand-Archive -Path server.zip -DestinationPath . -ErrorAction Stop'
else
  tar xzf server
fi
gguf=$(grep -oE 'https://huggingface.co/Qwen/[^)]+\.gguf' "$guide")
curl -fsSL --retry 2 "$gguf" -o model.gguf
printf '%s  model.gguf\n' 74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db | check
