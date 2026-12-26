# Rules for Director and omp

Open **Director → Rules**. Use **+** to write an instruction yourself, or ask
Director to propose one with a quote from a chat. A suggestion is not in force,
even if you said “remember”. Check the wording and audience before tapping the
tick. The pencil lets you change both; the cross dismisses it. Tap the text for
more evidence. A quote shows where an idea came from, not that the model
interpreted it correctly.

## Choose who needs it

- **Director**: only Director and its ordinary jobs. For example, “When writing
  a brief, give the goal and leave the implementation to the agent.” Director
  checks the list again on the next turn.
- **All agents**: Director and new omp sessions using this computer's profile,
  including terminal sessions. Keep these short: “When a check fails, tell me
  which behaviour is still unverified.”
- **Files**: a native omp reminder when an `edit` or `write` matches a glob
  such as `*.rs`. This does not catch shell commands or prevent writes.
- **Phrase**: a native omp reminder matching literal text, ignoring case, in
  the **agent's reply**, not in your prompt or its thinking.

The last two do not add the instruction to every prompt. They are reminders,
not enforcement. **When** is guidance for the model, not a trigger. Rules do
not grant permissions. Keep project-specific conventions in the project and
one-off context in the task. Don't save credentials or private chat extracts
as instructions. Pulse does not enable omp's separate memory system.

## Correct or forget

Tap a rule to edit it or use the bin to forget it. **History** lets you undo.
Forgetting stops future automatic use; it does **not** erase chat transcripts,
model context already sent, or the local rule history (including sources).
**Facts** pause after 90 days until confirmed. Other rules stay in force until
you change them. A possible contradiction is a prompt to check, not a change.
It stays flagged across quiet weeks until you confirm, edit or forget the rule,
or remove the review job.

Pulse manages only its own `rules/omp-pulse-rN.md` files in the omp profile.
If it reports a sync problem, check the named file. A manual edit or a file
owned by a different Pulse installation is not overwritten. Expiry is checked
on startup and about once a minute while Pulse is running. Open a **new** omp
session to pick up changes reliably. Sessions started without rules and other
profiles or machines do not receive those files.

There is room for 30 rules and 6,000 characters in total, including conditions
and triggers. Nothing gets silently evicted. The shared token estimate divides
shared rule characters by four; it excludes formatting, Director-only context
and triggered reminders. The actual count depends on the model and language.

## Optional weekly review

**Turn on** schedules Monday at 09:00 on the computer's clock. This uses
Director's model allowance and may cost money. **Pause** stops future reviews;
**Jobs** also lets you run one now or remove it. Turning it on does not run a
review immediately.

A review sends current rules and a sample of user messages to the configured
model. It looks back no more than seven days, since the last successful look.
At most 100 chats and 256 MiB of local files are considered; the message sample
is at most 200 messages and 20,000 bytes of JSON, **plus** rules and model
instructions. There is no model call for an empty sample. It skips replies,
known generated turns, quoted reply lines, long pastes and some obvious secrets.
These filters cannot recognise all sensitive text or tell who typed a pasted
message. Leave it off if you do not want that material sent for review.

Each review can propose up to three rules. At most eight suggestions can wait
at once. It can flag a rule and show why, but cannot approve, edit or remove
one. The counts of possible repeats and wrong recalls are model judgements
about complaints in the sample, **not** a measured accuracy rate. Zero doesn't
mean nothing went wrong. Total tokens and estimated cost relate to review runs.
