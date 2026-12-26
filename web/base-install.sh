#!/usr/bin/env bash
# The browser runs outside the test image so its libraries cannot satisfy any
# missing prerequisites. Both test servers stay on this runner's loopback.
set -euo pipefail
[[ $GITHUB_ACTIONS == true && $VM_KIND == github-hosted ]]
docker run --rm -d --name pulse-demo --network host -v "$PWD/README.md:/guide:ro" "$IMAGE" tail -f /dev/null
trap 'docker stop -t 1 pulse-demo >/dev/null' EXIT
docker exec -i pulse-demo sh -es <<'ROOT'
  test ! -x /usr/bin/curl && test ! -x /usr/bin/openssl
  if test -e /etc/alpine-release; then
    adduser -D demo
    tools=$(grep '^- Alpine: ' /guide | cut -d'`' -f2)
    runtime=$(grep -o 'apk add [^`]*llama-server llama.cpp-cpu' /guide)
  else
    useradd -m demo
    tools=$(grep '^- Debian or Ubuntu: ' /guide | cut -d'`' -f2)
    runtime=$(grep -o 'apt-get update && apt-get install libgomp1' /guide)
  fi
  for cmd in "$tools" "$runtime"; do
    test -n "$cmd"
    printf 'y\n' | sh -ec "$cmd" >/dev/null
  done
ROOT
user=(--user demo --env HOME=/home/demo --workdir /home/demo)
docker exec -i "${user[@]}" pulse-demo sh -es <<'INSTALL'
  test "$(id -u)" != 0 && test ! -e .omp
  sed -n '/curl .*https:\/\/omp\.sh\/install[ )]/{p;n;p;}' /guide > agent.sh
  test "$(wc -l < agent.sh)" -eq 2
  . ./agent.sh
  omp --version
  mkdir -p .omp/agent 'Example project' model
  for f in models.yml config.yml; do
    sed -n '/^`'"$f"'`$/,/^```$/p' /guide | sed '1,3d;$d' > ".omp/agent/$f"
    test -s ".omp/agent/$f"
  done
  cd model
  sed -n 's/^ *\.\/llama-server -m /\.\/llama-server -m /p' /guide > start
  test -s start
  if test -e /etc/alpine-release; then
    sed -i 's|^\./llama-server |llama-server |' start
    llama-server --version
  else
    server=$(grep -oE 'https://github.com/ggml-org/llama.cpp/releases/download/[^)]+-ubuntu-x64.tar.gz' /guide)
    curl -fsSL --retry 3 "$server" -o cpu
    echo '0aeb71e7a2227da4e52ce64b9af50a5eb7d232730f846cd3d586392cbd50e0ff  cpu' | sha256sum -c -
    tar xzf cpu --strip-components=1
    ./llama-server --version
  fi
  sed -i 's/$/ --metrics/' start
  gguf=$(grep -oE 'https://huggingface.co/Qwen/[^)]+\.gguf' /guide)
  curl -fsSL --retry 3 "$gguf" -o model.gguf
  echo '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db  model.gguf' | sha256sum -c -
INSTALL
docker exec -d "${user[@]}" pulse-demo sh -ec 'cd model; sh start >model.log 2>&1'
curl --retry-connrefused --retry 6 -fsSL http://127.0.0.1:8099/health | grep -q 'ok'
docker exec -i "${user[@]}" pulse-demo sh -es <<'PREPARE'
  umask 077
  export PATH="$HOME/.local/bin:$PATH"
  grep '^omp --no-session -p ' /guide > preflight
  (cd 'Example project'; sh ../preflight </dev/null) > answer 2>&1
  grep -iq 'ready' answer
  echo 'PASS CLI preflight: ready'
  sed -n '/curl .*\/main\/install\.sh[ )]/{p;n;p;}' /guide > pulse.sh
  test "$(wc -l < pulse.sh)" -eq 2
  . ./pulse.sh
  omp-pulse --version
  omp-pulse setup > setup.log 2>&1
  grep -q '127.0.0.1:7681/app/' setup.log
PREPARE
docker exec -d "${user[@]}" pulse-demo sh -ec 'export PATH="$HOME/.local/bin:$PATH"; omp-pulse serve >serve.log 2>&1'
curl --retry-connrefused --retry 6 -fsSL http://127.0.0.1:7681/app/ -o /dev/null
LINUX_BASE=yes MODEL=local node web/hosted-install.mjs
