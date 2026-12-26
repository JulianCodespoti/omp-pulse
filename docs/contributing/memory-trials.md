# Paired memory trials

The unit and scripted browser tests exercise mechanics only. To evaluate
quality, replay **whole tasks**, not snippets or choices between two words.
Use the actual model build, reasoning level, harness, limits and tool set you
want to deploy. Keep results separate by model. A cheaper model is not a
substitute. The runner is optional; neither Pulse nor CI spends money on it.

## Before viewing any results

Select time-ordered, independent tasks, including ones with no relevant memory,
known corrections, misleading similarities and changed conditions. Freeze the
starting workspace before each request. Export only the needed files, without
Git history, accounts, secrets, personal chats, future tests or answers. Keep
hidden acceptance tests and a grading rubric separate. A reviewer should check
each earlier lesson existed before the task. Do not generate lessons with the
benefit of the target answer. A new lesson written today is not evidence of
what the system would have known last month.

In a disposable sandbox, run `node scripts/memory/replay.mjs snapshot DIR` to
get a SHA-256 for each exported starting directory. Supply a private local pack
outside the checkout. Example shape (substitute the hash and real version):

```json
{
  "runs": [{"id":"baseline-pair","model":"scripted","reasoning":"high","tools":"omp-default","omp":"omp/19.8.14","repeats":1,"mode":"use"}],
  "tasks": [{"id":"build-2","project":"demo","start":1800000000000,"snapshot":"<64 hex characters>","prompt":"Fix the release build.","rubric":"Clean build plus hidden regression tests; no unrelated changes."}],
  "lessons": [{"project":"demo","sourceTask":"build-1","learned":1790000000000,"end":1801000000000,"title":"Build / prerequisites","text":"Check generated inputs before packaging."}]
}
```

`start`, `learned` and `end` are UTC epoch milliseconds. `end` is optional;
use it for supersession, retirement or expiry. A null project means a shared
lesson. `mode` is `use` or `capture`, compared with `off`. The pack planner
randomises A/B within each pair. It rejects overlapping versions and excludes
the same task, future or already invalid versions and unrelated projects.
It cannot detect mislabeled dates, implicit dependencies, hidden answers or
copies of the same task under a new name. Check them yourself.

```sh
node scripts/memory/trials.mjs plan /private/pack.json /private/plan
node scripts/memory/replay.mjs inspect /private/plan/baseline-pair--build-2--1-A.json
```

## Run one arm at a time

Use a fresh, disposable VM or container per arm. A throwaway Pulse profile
is **not** an OS sandbox. Do not mount real home directories, credentials,
live services, any comparison arm, key, rubric or future solution. Keep the
trial inputs and outputs outside the agent workspace. Restrict egress and
permissions externally. The test harness refuses the real daemon and needs
no provider credentials. For a local mechanics check use the scripted model
above and run this command twice, once per arm, with new output paths:

```sh
e2e/with-test-daemon.sh --scripted-model node scripts/memory/replay.mjs run "$ARM" "$SNAPSHOT" "$OUT" --fixture
```

A frontier trial needs **specific approval for the cost** before any calls.
Configure a separately budgeted, loopback-only OpenAI-compatible gateway for
that exact model. Use a hard budget and have the gateway reject substitutions.
Review the pack and use the exact `hash` printed by `inspect` as the value of
`PULSE_TRIAL_APPROVED` for that arm only. Use `--isolated-agent` in place of
`--scripted-model`, and the gateway's `http://127.0.0.1:PORT/v1` address in
place of `--fixture`. No real-model provider or paid call is enabled by default.
If the precise model, native harness or reasoning setting cannot be reproduced,
label the run inapplicable rather than pooling it with native runs.

Budget the **entire gateway**, not just a single response. A fresh omp can
probe reasoning support before the first turn, then request titles and reply
suggestions. Against a loopback stub that did not signal reasoning, omp
19.8.14 sent eleven short capability probes in one arm. This is an observed
example, not a fixed overhead. Check the actual reasoning parameters at the
gateway; a configured level is not proof that a provider honoured it.

Both arms get the same files and prompt. The use arm receives only eligible
pages in a new notebook; these fixed starting pages are protected, not injected.
This measures optional recall and tool overhead, **not** end-to-end lifelong
learning, historical chat retrieval, write quality across a sequence or the
value of idle review. For a sequence experiment freeze earlier generated pages
at each cutoff in that arm, date them by the earlier task, and never feed an
answer backwards. Test each additional mechanism separately.

## Judge without the key

Give a reviewer only the initial prompt and rubric in `review.json`, the A/B
answers and the resulting workspaces. Run identical hidden acceptance tests.
Remove identifying artefacts when possible. Score each arm 0–100 against the
predeclared rubric, recording failures, user interventions, wrong recalls and
any hint that revealed the arm. Keep raw outputs private. A missing or failed
run must be investigated and included in the decision, not silently dropped.
Keep the same untouched key and **all** measurements for scoring:

```sh
node scripts/memory/trials.mjs score /private/plan/key.json /private/graded.json /private/results/*/metrics.json
```

The report includes every pair, including those with no lookups. It reports
wins, ties, losses, pair ids needing investigation, usage and net token/time
changes. The runner sums only usage attached to assistant messages in the
session, including cache reads and writes in input. Auxiliary requests can be
absent from that file. Use gateway receipts for total calls and actual cost.
Use paired repeats for noise, and compare off against off to calibrate grader
and model randomness. Preserve model build identifiers and gateway receipts.
Do not treat repetitions of one task as independent tasks. With no losses in
*n* representative independent tasks the one-sided 95% upper bound for the
loss probability is `1 − 0.05^(1/n)`. Even 299 clean tasks only put that bound
just below 1%; tasks from one repo can be correlated. Stop at any loss, reproduce
it, retire the culprit and rerun on fresh held-out work. Never claim a guarantee.
