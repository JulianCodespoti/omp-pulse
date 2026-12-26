#!/usr/bin/env bash
# Temporary runner files, never uploaded. Verify both the upstream binary and model.
set -euo pipefail
cd "$RUNNER_TEMP"
mkdir model
cd model
case $RUNNER_OS in
  macOS) suffix=macos-arm64.tar.gz; sum=51e7cdb802fd2cf885bee0ef85ae0af97c4d39527b25d0cc19825ac86fbfd852 ;;
  Linux) suffix=ubuntu-x64.tar.gz; sum=0aeb71e7a2227da4e52ce64b9af50a5eb7d232730f846cd3d586392cbd50e0ff ;;
  Windows) suffix=win-cpu-x64.zip; sum=ca89c205048e38ec40f2408b8b9d1b5092db20c12e1ad4c71596c2c6f96a5c78 ;;
  *) exit 1 ;;
esac
check() {
  if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi
}
curl -fsSL --retry 2 "https://github.com/ggml-org/llama.cpp/releases/download/b13718/llama-b13718-bin-$suffix" -o server
printf '%s  server\n' "$sum" | check
if [[ $suffix == *.zip ]]; then
  mv server server.zip
  powershell.exe -NoProfile -NonInteractive -Command 'Expand-Archive -Path server.zip -DestinationPath . -ErrorAction Stop'
else
  tar xzf server
fi
curl -fsSL --retry 2 'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf' -o model.gguf
printf '%s  model.gguf\n' 74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db | check
