# extensions/

The two omp extensions the daemon carries. The omp
extensions are TypeScript loaded by omp itself through its extension API; the
daemon embeds their source at compile time with `include_str!`, so a binary
always ships the version it speaks to and an edit here needs a Rust rebuild.

## `omp-pulse-child.ts`: inside the daemon's own children

Phone controls for the omp children the daemon spawns with `--mode rpc-ui`.
Across omp 18 and 19, the daemon sends plan controls, tree navigation, entry
labels and user shell commands as RPC `prompt` slash commands (`/pulse-plan`,
`/pulse-goto`, `/pulse-label`, `/pulse-bash`). The extension replies through
`setStatus` frames that the daemon intercepts and never forwards.

- Embedded by `src/omp/child/extension.rs`, which writes it to
  `<state_dir>/child-extension/` (atomically, versioned per build) and passes it
  with `-e` to each child it spawns.
- Never installed into the user's own omp.
- After a normal turn, `composer.predictions` allows one metered side request
  through the active session. This replaces the interactive composer's
  prediction step in `rpc-ui`. Desktop sessions still make their own requests.
  Both record the offer in `model_usage`, so reconnecting only reads it.
- `/pulse-command-templates` exposes loaded project template metadata without
  copying template bodies. `/pulse-bash` uses the configured user shell for both
  context-including and context-excluding execution, with piped output.
- omp loads its model list once, at startup. `/pulse-refresh-models` brings a
  long-running child up to date before its picker or catalogue is read, and
  asks a model's own provider when choosing one the child has not heard of.
  The desktop extension does the same through the shared `pulse-models.ts`.
- Exact queue snapshots, removal and promotion share `pulse-queue.ts`. The daemon
  materialises its content-addressed support file before the child entrypoint;
  unsupported owner methods fail explicitly rather than falling back to text.

## `omp-pulse-control.ts`: inside the desktop omp

The desktop link and desktop controls. It runs inside the user's own omp
process, the only process allowed to write its session file, and dials the
daemon over one loopback WebSocket (`link.json` in the daemon's state
directory names the port and token): the agent's own events and the dialogs its
terminal shows go out, and prompts, steers, aborts, renames, model and reasoning
changes and dialog answers come back, executed through omp's API. The phone
therefore never becomes a second writer. How this fits the other live paths is
in [docs/internals/desktop-integration.md](../docs/internals/desktop-integration.md).

- Embedded by `src/omp/desktop/install.rs` and installed into omp's agent
  directory (`extensions/`) by `omp-pulse setup` and
  `omp-pulse desktop-control install`. The installer respects omp's agent
  directory and profile configuration and refuses to overwrite a file that does
  not carry its managed marker.
- The installer writes the same queue support module under the private,
  content-addressed `pulse-support/` directory outside extension autodiscovery,
  then installs the entrypoint with its matching import. Existing unequal
  content-addressed files are refused, not overwritten.
- The source contains the placeholder `__OMP_PULSE_STATE_DIR_JSON__` exactly
  once. The installer replaces it with the daemon's state directory as a JSON
  string literal, which is how the extension finds the daemon; an embedded
  source with any other count of placeholders is refused.

## Tern

There is no Tern plugin or helper. The control extension (`omp-pulse-control.ts`)
links from a Tern pane like any other terminal; "Open on laptop" can also launch
a Tern tab directly (see [docs/user/configuration.md](../docs/user/configuration.md#tern)).

## Tests

`extensions/test/*.test.mjs` run under `node --test` (the gate's "extension and
tooling tests" step) and import the extension source directly:

```sh
node --test "extensions/test/*.test.mjs"
```

End-to-end coverage with a real omp is in `e2e/omp/verify-bridge.mjs`,
`e2e/omp/verify-desktop-control.py`, `e2e/omp/verify-desktop-dialogs.py`,
`e2e/omp/verify-tern-handoff.mjs` and `e2e/browser/verify-plan-tree.mjs` (see
[e2e/README.md](../e2e/README.md)).
