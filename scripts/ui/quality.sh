#!/usr/bin/env bash
# Run serially against the embedded build. A busy compiler skews frame timing.
set -euo pipefail
cd "$(dirname "$0")/../.."
# Both measurement tools also support manual, non-gating spot checks. Never
# let their live overrides outrank the harness's synthetic credentials.
unset OMP_PULSE_BASE OMP_PULSE_TOKEN
export OMP_PULSE_E2E_APP=embedded

# Keep all the evidence from a failing run. In particular a missed touch
# target should not suppress the stress case and the timing reports.
failures=()
check() {
  local label=$1
  shift
  if ! "$@"; then failures+=("$label"); fi
}

# The release gate already ran the normal-size browser suite.
if [[ ${1:-} != --after-browser ]]; then
  check journeys e2e/run.sh e2e/browser/verify-{switch-landing,warm-tail,stream-continuity,composer-input,edit-message,quote-reply,edge-feel,commands,surfaces,link-state,a11y,live-agents,owned-session,ask-compat,composer-busy-enter,director}.mjs
fi
check stress env OMP_PULSE_STRESS=1 e2e/run.sh e2e/browser/verify-switch-landing.mjs
check camera node scripts/ui/states/capture.mjs --only composer-reply,composer-reply-focused,live-catch-up,live-thought-prose-call,pair-android-link,chat-short,chat-code-,chat-quote,chat-review,chat-long-reply,chat-track-strip,chat-edit-message,files-sheet,files-search,terminal-result,agents-sheet,workspace-changes-files,workspace-changes-expanded,workspace-html-,file-editor,composer-storage-full,director-image,director-handoff,sessions-run-on-switcher,settings-run-on-computers,page-preview-file,settings-performance,settings-performance-report
mkdir -p audit
check tap-to-content e2e/with-test-daemon.sh node scripts/measure-ttc.mjs --gate --json=audit/ui-tap.json
check motion e2e/with-test-daemon.sh node scripts/measure-motion.mjs --worst --gate --json=audit/ui-motion.json
if ((${#failures[@]})); then
  printf 'Failed checks: %s\n' "${failures[*]}" >&2
  exit 1
fi
