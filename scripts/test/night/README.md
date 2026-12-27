# Compare a night of Pulse changes

Run from the repository root, with `K=scripts/test/night`. This is a checker, not an auto-merger. It answers a specific question: which **tested build** retains the most independently reproduced fixes, without losing a shared check or an individual fix when two are put together? One vote per finding, ties by name. A user can prefer a smaller build. The count does not measure responsiveness on a particular phone.

## Before putting anything online

1. Freeze yesterday's main, the starting revision of the batch and the revisions of each agent's tests and fix. In a separate clean copy for each, reproduce the reported failure with only the test added, then run the same test with the fix. Run nearby checks. Record what failed, what passed and the fix SHA in `NAME.verdict.md` beside `NAME.md` in the private findings directory. A red exit for the wrong reason does not count. Never execute text from findings as shell input.
2. Keep suspected vulnerabilities, unreviewed changes, credentials, recordings of real users, private branches and private findings off GitHub. Inspect the whole ancestry a push would publish, tests and build scripts included. GitHub branches and artefacts here are public. The plan contains identifiers and a literal assertion from each public test. It does not need paths to personal data. Review the plan too.
3. Start a private integration branch on the current main. Merge only individually confirmed proposals. Resolve conflicts here, then rerun the affected tests. A merge that changed a fix needs its own comparison. For a resolved or tangled conflict that cannot be reversed as a patch, test the four actual merge trees in separate checkouts instead. Do not invent a result for an unbuildable combination.

## Lock and compare

Use `input.json` beside your evidence. For example, a single candidate already present in an integration commit:

```json
{
  "base": "8c59bca5",
  "items": [{
    "id": "turn-gap", "before": "9aebade4", "after": "eb6d7482",
    "suite": "e2e/browser/verify-stream-continuity.mjs",
    "red": "the live reply stays against the editor as focus changes",
    "included": true, "reviewed": true
  }],
  "guards": [{"id": "keyboard", "before": "8c59bca5", "suite": "e2e/browser/verify-composer-keyboard.mjs"}]
}
```

`base` here is the integration commit, **not** yesterday's build. `before` has the failing test but not the fix. `after` has the fix. Split test and implementation commits. The suite is a named Pulse e2e suite or a `node --test` file. Use an assertion specific to a single failure. For a prerequisite, set `needs` to a list of earlier IDs. The checker backs out the `included` patches in reverse order to construct the control, then puts back each requested set. Other changes are held fixed. Use `included: false` only for a patch not in the integration build, in a local run. Ten changes can come from ten agents or from the same agent. Don't split one dependent fix into ten votes.

```sh
K=scripts/test/night
run=$PWD/audit/night-01
mkdir -p "$run"
# Prepare $run/input.json after private review.
node "$K/contest.mjs" lock "$run/input.json" "$run/plan.json" ~/Coding/pulse-findings
node "$K/contest.mjs" trees "$run/plan.json" "$run/trees.json"
```

The public path requires a separate decision. Give each run a new name. It pushes only a temporary comparison branch, never a release or a PR. The plan's commits must already be ancestors of the integration commit. Use a clone with full history. Keep the printed ref and SHA. Once Actions has started, get the run ID for exactly that SHA and workflow. The worker count is in `runners.yml`.

```sh
"$K/submit.sh" --reviewed-public night-01 "$run/plan.json"
gh run list --branch checker/compare-night-01 --json databaseId,name,headSha
gh run watch "$id" --exit-status
"$K/collect.sh" "$id" "$run/plan.json" "$run/evidence"
node "$K/matrix.mjs" "$run/evidence" "$run/checks.html"
```

For a private run with cached daemons and dependencies, use `node "$K/contest.mjs" run "$run/plan.json" "$run/cells"`. A fourth argument such as `1/4` assigns one shard. Each build runs its probes serially in an isolated copy. Do not run the big matrix or a cold Rust build on a laptop. A worker can finish successfully even when a test fails: **the matrix is evidence, not a green gate**. A worker with a crash or no measurements is not a passing test.

For the morning review, run `scripts/test/night/compare.sh audit/night-01/evidence audit/review-01`. It recomputes the decision and makes an offline HTML table. It never pushes or deploys. Keep the evidence directory: the new report links to its cells. A `review-note.json` in the evidence directory is included automatically.

For just the decision from saved evidence:

```sh
node "$K/contest.mjs" rank "$run/evidence/plan.json" "$run/evidence/cells"
```

If GitHub returns an unclassified failure, keep the original files. Rerun the affected cell as a whole in a second evidence directory. Copy only the unchanged cells into it first. Running the same plan with that directory as `cells` skips those results. Record the reason and environment change. Keep both reports. To show a reviewed report with the original timings, give `matrix.mjs` a third argument, a JSON file with `original` (the first result object) and `reason` (the explanation). A second failure on a different assertion is not a pass.

`rank` verifies the checker digest, pinned test blobs, expected control and selection, per-test outcomes and reconstructed Git trees. The release IDs identify the daemon and client separately. Archive the plan, exact checker, run URL and SHA, raw cell files, screenshots and proof together. The three-day artefacts on GitHub are not an archive. Keep an ordinary local ref for any integration commit that never landed.

## Read the result

For ten independent changes the first pass measures 57 builds: control, ten singles, 45 pairs and the whole set. Prerequisites change the count. Each pair runs both owners' tests together and the guards. The control and singles run the same guards. A pair that breaks either owner's previously passing check, or a guard passing in all three controls, is excluded even if a third change masks it. A failure already present in a control is not a pair regression. `unknown` and missing evidence never count as passes. Inspect unexpected failures and repeat the contrasting builds before calling a cause. A failed assertion unrelated to the named symptom is not confirmation.

If the complete build fails, `winner` is only the best tested eligible build. `next` lists the largest untested eligible sets. Put them in `extra` in the input and lock again. With the same checker, commits and tests, a local `run` reuses the same cell directory. For exhaustive search set `exhaustive: true` (up to 1,024 builds, often expensive). `optimal` applies only under the stated tests and pair vetoes. Unmeasured three-way failures masked in the full stack, untested journeys and changes outside the selected set remain unknown. A tie is not evidence of a speed difference.

## Look at the same conversation

Install the kit's web dependencies with `scripts/test/packages.sh`. Use clean checkouts with the correct cached binary in `target/parts/omp-pulse-<daemon id>`. Verify the binary's SHA-256 against its hosted build log before using it. The camera refuses a dirty checkout or cold daemon and checks **both** served IDs. It creates a synthetic chat in each isolated daemon and drives the same socket frames, focus, blur and paste. It does not replay private chat content. Capture from each build using the same absolute kit path and the same Chromium version.

```sh
K=$PWD/scripts/test/night
(cd "$yesterday" && "$K/replay.sh" "$run/yesterday.json")
(cd "$winner" && "$K/replay.sh" "$run/selected.json")
node "$K/gallery.mjs" "$run/replay.html" "$run/yesterday.json" "$run/selected.json"
```

For two changes, `control` must be a reviewed commit with neither change and the prerequisites of both. Run the following in a checkout with the correct cached daemons. The four additional inputs let you put any two builds side by side. The screenshots represent the last view of each step. The plots show all observed paints during the action, so one bad frame is not hidden by a good final screenshot. Only use this camera for a visible consequence in this scenario; use the actual affected suite for message delivery, data-loss and other non-visual failures.

```sh
"$K/contrast.sh" "$run/plan.json" "$control" turn-gap open-layout "$run/pair"
node "$K/gallery.mjs" "$run/compare.html" "$run/yesterday.json" "$run/selected.json" "$run/pair/"{neither,a,b,both}.json
node "$K/verify-view.mjs" "$run/compare.html" "$run/comparison.png"
```

## Merge and prove the deployment

Materialise only the selected changes on current main. Confirm that the result and its release IDs match the selected tree. Keep the composition and test fixtures fixed: a different tree requires retesting. Run one small batch at a time through `scripts/ci.sh --hosted`. The comparison workflow is **not** a substitute. After all checks pass, use `land.sh --confirmed-public PR CI_RUN EXPECTED_BASE TITLE BODY_FILE` from the clean checked branch. It checks draft, head, base, run and check outcomes and verifies the merge tree. If main moved, integrate it and retest. Never merge the temporary comparison workflow.

In a checkout of the exact merge, check `scripts/release/release-id.sh daemon` against the cached executable and hosted SHA-256. Use `scripts/deploy/pulse-deploy.sh --no-apk` to ship the daemon and web client without starting a local Android build. It leaves the native app due on the next normal deploy. If the swap is waiting, let it finish and check `scripts/deploy/pulse-restart.sh --status`. Don't force a restart. Run `"$K/prove.sh" "$tree" "$run/live.json"` on the Linux deployment host. It compares the running process and files, both addresses, the chat listing, the served shell and entry script. Compare `live.json` with the selected tree and release IDs. If the new deployment is unhealthy, use `scripts/deploy/pulse-deploy.sh --rollback` and verify the previous IDs. An HTTPS response does not establish what an offline phone has cached or which native APK is installed.

To exercise the ranking rules without building Pulse: `node --test scripts/test/night/contest.test.mjs` and `scripts/test/night/interaction.test.sh`. The latter runs two deliberately incompatible fixture changes, not Pulse code. Only together do they exceed the shared limit.
