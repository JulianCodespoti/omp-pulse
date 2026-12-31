#!/usr/bin/env bash
# Real sender, receiver, transfer and pointer changes, with no network or live state.
set -euo pipefail
cd "$(dirname "$0")"
home=$(mktemp -d)
trap 'rm -rf -- "$home"' EXIT
export HOME="$home" PATH="$home:$PATH" OMP_PULSE_STATE_DIR="$home/source"
source_dir=$OMP_PULSE_STATE_DIR/client
peer="$home/peer with spaces"
desktop="$peer/client"
mkdir -p "$source_dir" "$desktop"
cat >"$home/ssh" <<'SH'
#!/usr/bin/env bash
set -eu
[[ ! -e $HOME/offline ]] || exit 255
if [[ -e $HOME/truncated ]]; then exec bash -c "${!#}" </dev/null; fi
exec bash -c "${!#}"
SH
cat >"$home/curl" <<'SH'
#!/usr/bin/env bash
set -eu
if [[ $0 == *.exe ]]; then dir="$HOME/peer with spaces"; else dir="$HOME/source"; fi
read -r header
[[ $header == 'Authorization: Bearer fixture' ]]
read -r id <"$dir/id"
read -r protocol <"$dir/protocol"
read -r client <"$dir/client/for-$id"
if [[ -e $dir/refuse ]]; then read -r client <"$dir/refuse"; fi
printf '{"ok":true,"daemonId":"%s","releaseId":"%s","protocolVersion":%s,"minClientProtocolVersion":5}\n' "$id" "$client" "$protocol"
SH
chmod +x "$home/ssh" "$home/curl"
ln -s curl "$home/curl.exe"
source_id=11111111111111111111
peer_id=22222222222222222222
before=aaaaaaaaaaaaaaaaaaaa
after=bbbbbbbbbbbbbbbbbbbb
for dir in "$OMP_PULSE_STATE_DIR" "$peer"; do
  echo fixture >"$dir/token"
  echo 5 >"$dir/protocol"
  echo '{"port":1234}' >"$dir/daemon.json"
done
echo "$source_id" >"$OMP_PULSE_STATE_DIR/id"
echo "$peer_id" >"$peer/id"
point="$desktop/for-$peer_id"
for id in "$before" "$after"; do
  mkdir -p "$source_dir/$id/assets"
  echo "$id" >"$source_dir/$id/release-id"
  echo page >"$source_dir/$id/index.html"
  echo app >"$source_dir/$id/assets/app.js"
done
cp -R "$source_dir/$before" "$desktop/"
echo "$before" >"$point"
publish() {
  echo "$1" >"$source_dir/for-$source_id"
  echo "$source_id $1" >>"$source_dir/.deployed"
}
mirror() { python3 pulse-mirror.py test-peer "$peer"; }
refused() { if mirror >"$home/log" 2>&1; then echo 'expected mirror to fail' >&2; exit 1; fi; [[ $(cat "$point") == "$before" ]]; }
publish "$after"
touch "$home/offline"
refused
rm "$home/offline"
touch "$home/truncated"
refused
[[ ! -d $desktop/$after ]]
rm "$home/truncated"
echo 4 >"$peer/protocol"
refused
echo 5 >"$peer/protocol"
echo "$before" >"$peer/refuse"
refused
rm "$peer/refuse"
mirror
[[ $(cat "$point") == "$after" && ! -e $desktop/for-$source_id ]]
diff -r "$source_dir/$after" "$desktop/$after"
mirror
publish "$before"
mirror
[[ $(cat "$point") == "$before" ]]
# A directory that has not gone live must never be distributed.
echo "$after" >"$source_dir/for-$source_id"
refused
# Publishing several clients must not retire an existing desktop build.
for n in {1..7}; do
  id="bbbbbbbbbbbbbbbbbbb$n"
  cp -R "$source_dir/$after" "$source_dir/$id"
  echo "$id" >"$source_dir/$id/release-id"
  publish "$id"
  mirror
  [[ $(cat "$point") == "$id" ]]
done
[[ -d $desktop/$before && ! -d $desktop/bbbbbbbbbbbbbbbbbbb1 && -d $desktop/bbbbbbbbbbbbbbbbbbb3 ]]
echo 'paired web deployment passed'
