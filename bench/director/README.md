# Director: coordinating a coding push

**13 of 13 pushes finished without another human message, up from 0 of 13.** The new path uses the test commands and dependency you specify on the phone. It does not ask a model to infer them from conversation. This result applies to existing chats with checkable work in one local folder, not to arbitrary coding tasks.

[Phone setup](results/director-push-editor.webp) · [Worker picker](results/director-push-picker.webp) · [Worker board](results/director-push-board.webp) · [Supervision](results/director-supervision.webp) · [Per-run timings and actions](results/verified.txt)

## What you do on the phone

In Director > Jobs, add a chat job, choose Supervise and enable **Coordinate a coding push**. Pick the folder, then two to ten recent chats, each with an existing human task. Give each an exact foreground test command. Optionally mark one **Run last**. Allow Verify for failed or missing checks and Redirect for a different command. Choose a budget, action cap and deadline. Allow at least one action for each unfinished task, including integration. Setup time and writing the original tasks are not included in the timings.

Director can ask each worker once on its pinned request. It waits for a matching tool result and terminal reply, not a claim in prose. A later edit in that chat invalidates the check. The integration check must have started after all input checks finished. The barrier controls Director's handoff, not edits a person or a worker makes independently. A green check is not proof of an unchanged Git tree, a good test or the absence of another process editing a file. The worker still controls its own tools. There is no automatic merge, publication or approval.

## Paired sample

Same 13 specifications and starting states, one run per version. Baseline: local `cc64ad9a` (#116 including #109), daemon `555b398fc1c4384bd354`. Candidate: daemon `57b8bc1e27f4ed39a303` in this worktree. The baseline already got the commands, target chats and ordering in prose. The candidate **also** received the explicit checks and dependency in `policy.push`. This compares two workflows, not two models on an identical prompt.

| Measurement | Before | Named checks |
|---|---:|---:|
| Pushes completed | 0/13 | 13/13 |
| Passing files, including four green controls | 17/39 | 39/39 |
| Director inference calls | 47 | 0 |
| Director tokens | 137,356 | 0 |
| Director model cost | $2.296768 | $0 |
| Worker tokens | 18,363 | 53,095 |
| Worker model cost | $0.346992 | $1.001584 |
| All tokens | 155,719 | 53,095 |
| All model cost | $2.643760 | $1.001584 |
| First evidence saved, median | 57 ms | 66 ms |
| First action recorded, median | 4,615 ms | 66 ms |
| First action recorded, p90 | 5,257 ms | 99 ms |
| First worker model request, median | 5,121 ms | 786 ms |
| Time to grader exit, median | 37,996 ms | 13,862 ms |

**What cleared 10×:** the median time from job creation to a durable steering decision improved 69.9×. The first baseline inference alone took a median 4,064 ms. Local classification removed 100% of Director model usage here. That is not a finite cost multiple and not zero CPU or worker cost.

**What did not:** saving the first evidence was already fast. First worker contact improved 6.5×, not 10×. Even subtracting the entire measured decision time from each candidate trial leaves a median 709 ms to dispatch, start the writer and reach the model bridge. That alone exceeds the 512 ms target for 10× cold contact. This bounds improvements available from understanding alone on these traces, not future work on worker startup. All-model cost fell 2.64×. The measured workers alone cost $1.001584, versus $0.264376 for a 10× total reduction. Baseline workers did much less work. Baseline grader exit includes waiting for inactivity after incomplete work, **not** a time to successful completion.

### What finished and what needed help

* [SQL before](results/before.jsonl) and [after](results/after.jsonl): ten SQLite reporting projects. Account and region each had sum, maximum, minimum, positive-count and distinct-count variants. Each project required a score query, a volume query and an ordered, filtered join. All ten scores passed in both arms. Baseline left volume unfinished in cases 1, 2, 4, 5, 7 and 8 and the join unfinished in all ten. The candidate corrected all six drifts, left the four ready volumes alone and finished every join. The grader compared exact columns, values and order against Python references over 20 unseen seeds per file.
* [Python before](results/field-before.jsonl) and [after](results/field-after.jsonl): three additional services. The baseline finished price, CSV parsing and interval clipping. It needed help with freight and checkout, distinct-user tally and ranking, and merging busy times and finding free slots. The candidate finished all nine files. The three integrators imported both prerequisite modules. Each file passed 800 hidden examples. Checkout took 24.743 s, ranking 39.094 s and availability 41.437 s including grading.
* Baseline needed the person to restart coordination on all 13 projects: nine unfinished prerequisites and 13 integrations at cutoff. These are **22 missing deliverables**, not a measured count of manual messages. No manual rescues in either arm. The candidate delivered 26 Verify and nine Redirect prompts. In all nine pushes with two unfinished inputs, the second worker was contacted before the first returned its first model response. No retries by Director, early integrations, duplicate deliveries, requests to ready controls, timeouts or adapter errors in the paired sample.

### Without named checks

[Two extra runs on the candidate](results/plain.jsonl) used the old prose-only request (`arm: before` selects the payload, not the binary). Neither met the strict pass rule. Case 0 produced all three files but needlessly steered the already-green volume worker at 24.915 s. Case 1 corrected both input queries but left the report undone. Director spent 36,903 tokens ($0.618736) over 14 calls, with first decisions at 7.612 s and 6.221 s. Reopening unserved checkpoints helps reach the next worker, but a reviewer can still choose the wrong one or stop. The result above **does not carry over to free-form supervision**. These are separate controls, not replacements for any of the paired runs.

### Stops and live transitions

* [Three desktop-link probes](results/timing.jsonl) started with three running owners. Synthetic owners flushed terminal messages and sent real link events to the isolated daemon. It recognised a passed check in 266–319 ms and a different command in 271–292 ms. Redirect was withheld. The third owner sent nothing. With 292 s of inactivity seeded, the job paused 2.071–2.184 s after crossing five minutes, without a new event. These are API observations, not phone notification timings. The scheduler coalesces events for 250 ms and checks active pushes every five seconds when quiet. A live foreground tool gets 30 minutes. Sleep is excluded. Those thresholds are intentional, not instant detection of a hang.
* [Phone control](results/stops.jsonl): a headless 390 × 844 touch viewport configured ten workers through the real editor. One check passed. Five questions needed a human, including those after failed, unmatched, stale or asynchronous results. One worker was interrupted, one had an earlier generated checkpoint to review and another ran a different command without permission to redirect. Integration waited. The job paused without a model review or a send. The linked screenshots use the state camera's smaller, labelled example, not a physical phone.
* Expect manual review for ambiguity, a changed request, unavailable or uncertain delivery, a stopped worker, a question or permission prompt, a remaining failure after the one intervention, an exhausted limit or an unproved dependency. A tool other than foreground bash, a command with a directory override, concurrent calls, shell operators in the configured check or a different spelling are not equivalent proofs. This is command-level drift detection, not general semantic review. The grant stops new work, not already running tools. Workers across different folders, arbitrary dependency graphs and generating a team from a single brief are outside this path.

## How to interpret the evidence

These are controlled coding runs, not replays of a person's work. Each creates a temporary Git repository with a detached disposable worktree, three seeded JSONL histories, its own daemon, state, profile, port and loopback provider. The agents that receive prompts are real `omp` RPC children. The model never has a general shell. The adapter passes the Director messages and tool definitions to a tool-less `omp -p --no-session` process and uses its chosen action. It passes only the relevant task, request and files to each worker. SQL workers return one SELECT or wait; the adapter writes the selected file, calls the real foreground grader through the worker and supplies the terminal reply. Python workers choose whether to edit and test, test again or stop. They see the actual previous test output and can retry up to the call cap. Only the exact check can run. Submitted Python executes under `bwrap` with isolated namespaces, read-only sources and resource limits. SQL runs through a restricted in-memory SQLite connection. No production code, chat, deployment or actual phone is part of the workload.

The SQL fixtures were fixed before tuning. The Python set was added separately and fixed before its paired runs. The sets share a coordination pattern: a failed check, a second worker that drifted or is already done, and a waiting integrator. An early adapter pilot had JSON parsing errors. An early development daemon refused both sends because the story and writer hashed different line endings. Those development probes are not scored runs. The latter now has a regression test. The files here include every scored run, with submitted source, not just passing traces. Both services and SQL used one model, `gpt-6.3-astra`, low thinking. The usage records sum the provider's event counts and estimates at $16/M input, $80/M output and $1.60/M cached reads (none observed). Not invoices. These figures include the inference bridge's JSON framing. They exclude development, controls, side-channel canned replies, initial fixture preparation and CPU. One new model process per call makes these cold observations, not native warm API latency. Machine load and provider response times varied, and the arms were not interleaved.

`first` and `observed` are measured from the create POST until an HTTP poll sees a saved action or evidence, respectively (50 ms polling). `deliveries[].ms` measures arrival at the worker's model bridge. `totalMs` includes grading. A job ends at pause, 13 s of inactivity with no review or inference pending, or 90 s for SQL / 150 s for Python. This is a test of prompt follow-through, not what another scheduled look 30 minutes later might do. Success requires all three hidden grades and checks, a handoff after both inputs, no second or unnecessary send, no adapter error and no timeout. It is not a measure of all possible programming tasks. Even treating these **correlated** cases as independent, 13/13 would give only a 79.4% one-sided 95% exact lower bound. A 90% population guarantee has not been demonstrated.

## Reproduce

From this repository root, **no model calls** to check the evidence (Linux, Python 3.11+, SQLite, bubblewrap):

```sh
sha256sum -c bench/director/results/{frozen,field}.sha256
python3 -I bench/director/report.py | diff -u bench/director/results/verified.txt -
```

The next commands **consume model allowance**. Build the baseline daemon with `scripts/release/build-part.sh daemon` in a separate disposable copy of `cc64ad9a` first. Pass its absolute output path as `BASE_BIN`. Run the scripts below in this worktree with the repository test prerequisites, `omp` and the model available. They use `e2e/with-test-daemon.sh --isolated-agent`, not an existing Pulse endpoint. Redirect stdout to new files to preserve the supplied traces. Expect model variation.

```sh
export DIRECTOR_BENCH_MODEL=gpt-6.3-astra
export OMP_PULSE_TEST_CLIENT="$(scripts/release/build-part.sh client)"
NEW_BIN="$(scripts/release/build-part.sh daemon)"
for mode in before after; do
  if [ "$mode" = before ]; then export OMP_PULSE_TEST_BIN="${BASE_BIN:?}"; else export OMP_PULSE_TEST_BIN="$NEW_BIN"; fi
  node bench/director/run.mjs "$mode" 0,1,2,3,4,5,6,7,8,9
  bash bench/director/field.sh "$mode" 0,1,2
done
# Same new daemon, now omit the structured policy:
node bench/director/run.mjs before 0,1
```

Controls and screenshots, with no purchased model calls:

```sh
export OMP_BIN="$PWD/e2e/lib/director-omp.sh"
e2e/with-test-daemon.sh --isolated-agent node bench/director/stops.mjs --phone
for i in 1 2 3; do e2e/with-test-daemon.sh --isolated-agent node bench/director/timing.mjs; done
node scripts/ui/states/capture.mjs --only director-push,director-supervision --vite
```
